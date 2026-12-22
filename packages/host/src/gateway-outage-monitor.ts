import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

const GATEWAY_PROBE_TIMEOUT_MS = 20_000;
const GATEWAY_PROBE_INITIAL_BACKOFF_MS = 60_000;
const GATEWAY_PROBE_MAX_BACKOFF_MS = 300_000;

type GatewayProbeFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

interface GatewayOutageStatus {
	readonly baseUrl: string;
	readonly active: boolean;
	readonly consecutiveFailures: number;
	readonly nextBackoffMs: number;
	readonly startedAtMs: number;
	readonly lastProbeAtMs?: number;
	readonly lastError?: string;
	readonly affectedThreadIds: readonly string[];
}

export interface GatewayRecoveryEvent {
	readonly baseUrl: string;
	readonly recoveredAtMs: number;
	readonly affectedThreadIds: readonly string[];
}

interface GatewayFailureInput {
	readonly baseUrl: string;
	readonly threadId?: string;
	readonly status?: number;
	readonly message?: string;
	readonly headers?: Readonly<Record<string, string>>;
}

interface GatewayOutageMonitorConfig {
	readonly fetch?: GatewayProbeFetch;
	readonly probeTimeoutMs?: number;
	readonly initialBackoffMs?: number;
	readonly maxBackoffMs?: number;
	readonly clock?: Clock.Clock;
	readonly onRecovered?: (event: GatewayRecoveryEvent) => Effect.Effect<void> | void;
}

export interface GatewayOutageMonitorService {
	readonly recordFailure: (input: GatewayFailureInput) => Effect.Effect<void>;
	readonly recordSuccess: (baseUrl: string) => Effect.Effect<void>;
	readonly registerAffectedThread: (baseUrl: string, threadId: string) => Effect.Effect<void>;
	readonly askNow: (baseUrl: string) => Effect.Effect<boolean>;
	readonly isOutage: (baseUrl: string) => Effect.Effect<boolean>;
	readonly status: (baseUrl: string) => Effect.Effect<GatewayOutageStatus | undefined>;
	readonly snapshot: () => Effect.Effect<readonly GatewayOutageStatus[]>;
}

export class GatewayOutageMonitor extends Context.Service<
	GatewayOutageMonitor,
	GatewayOutageMonitorService
>()("@hudson/host/GatewayOutageMonitor") {}

interface MutableProbeEntry {
	readonly baseUrl: string;
	readonly probeUrl: string;
	readonly startedAtMs: number;
	consecutiveFailures: number;
	nextBackoffMs: number;
	lastProbeAtMs: number | undefined;
	lastError: string | undefined;
	headers: Readonly<Record<string, string>> | undefined;
	readonly affectedThreads: Set<string>;
	wakeDeferred: Deferred.Deferred<void> | undefined;
	fiber: Fiber.Fiber<void, never> | undefined;
}

export function normalizeGatewayBaseUrl(raw: string): string {
	const parsed = URL.parse(raw);
	if (!parsed) return raw.replace(/\/+$/u, "");
	const cleanPath = parsed.pathname.replace(/\/+$/u, "");
	return `${parsed.origin}${cleanPath}`;
}

function buildModelsProbeUrl(normalizedBaseUrl: string): string {
	if (normalizedBaseUrl.endsWith("/models")) return normalizedBaseUrl;
	return `${normalizedBaseUrl}/models`;
}

function toPublicStatus(entry: MutableProbeEntry): GatewayOutageStatus {
	return {
		baseUrl: entry.baseUrl,
		active: true,
		consecutiveFailures: entry.consecutiveFailures,
		nextBackoffMs: entry.nextBackoffMs,
		startedAtMs: entry.startedAtMs,
		...(entry.lastProbeAtMs !== undefined ? { lastProbeAtMs: entry.lastProbeAtMs } : {}),
		...(entry.lastError !== undefined ? { lastError: entry.lastError } : {}),
		affectedThreadIds: [...entry.affectedThreads],
	};
}

function makeGatewayOutageMonitor(
	config: GatewayOutageMonitorConfig = {},
): Effect.Effect<GatewayOutageMonitorService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const clock = config.clock ?? (yield* Clock.Clock);
		const probeFetch = config.fetch ?? globalThis.fetch;
		const probeTimeoutMs = Math.min(
			GATEWAY_PROBE_TIMEOUT_MS,
			Math.max(100, config.probeTimeoutMs ?? GATEWAY_PROBE_TIMEOUT_MS),
		);
		const initialBackoffMs = Math.max(
			10,
			config.initialBackoffMs ?? GATEWAY_PROBE_INITIAL_BACKOFF_MS,
		);
		const maxBackoffMs = Math.max(
			initialBackoffMs,
			config.maxBackoffMs ?? GATEWAY_PROBE_MAX_BACKOFF_MS,
		);
		const scope = yield* Effect.scope;
		const entriesRef = yield* Ref.make<Map<string, MutableProbeEntry>>(new Map());
		const closedRef = yield* Ref.make(false);

		const probeOnce = (
			probeUrl: string,
			headers: Readonly<Record<string, string>> | undefined,
		): Effect.Effect<{ readonly ok: boolean; readonly detail?: string }> =>
			Effect.gen(function* () {
				const controller = new AbortController();
				const doFetch: Effect.Effect<{ readonly ok: boolean; readonly detail?: string }> =
					Effect.tryPromise({
						try: async (signal) => {
							const combined = AbortSignal.any([controller.signal, signal]);
							const reqHeaders = new Headers({
								accept: "application/json",
								...headers,
							});
							const response = await probeFetch(probeUrl, {
								method: "GET",
								headers: reqHeaders,
								redirect: "manual",
								signal: combined,
							});
							if (response.body) {
								await response.body.cancel().catch(() => {});
							}
							if (
								response.type === "opaqueredirect" ||
								(response.status >= 300 && response.status < 400)
							) {
								return { ok: false, detail: `redirect HTTP ${String(response.status)}` };
							}
							if (response.ok) {
								return { ok: true };
							}
							return { ok: false, detail: `HTTP ${String(response.status)}` };
						},
						catch: (error) => (error instanceof Error ? error.message : String(error)),
					}).pipe(Effect.catch((detail) => Effect.succeed({ ok: false as const, detail })));

				const timer = clock.sleep(Duration.millis(probeTimeoutMs)).pipe(
					Effect.map(() => {
						controller.abort();
						return {
							ok: false as const,
							detail: `probe timeout after ${String(probeTimeoutMs)} ms`,
						};
					}),
				);

				return yield* Effect.raceFirst(doFetch, timer);
			});

		const notifyRecovery = (event: GatewayRecoveryEvent): Effect.Effect<void> => {
			if (!config.onRecovered) return Effect.void;
			return Effect.tryPromise({
				try: async () => {
					const res = config.onRecovered?.(event);
					if (res !== undefined && Effect.isEffect(res)) {
						await Effect.runPromise(res as Effect.Effect<void>);
					}
				},
				catch: () => undefined,
			}).pipe(Effect.ignore);
		};

		const runProbeLoop = (normalizedBaseUrl: string): Effect.Effect<void> =>
			Effect.gen(function* () {
				while (!(yield* Ref.get(closedRef))) {
					const entries = yield* Ref.get(entriesRef);
					const entry = entries.get(normalizedBaseUrl);
					if (!entry) return;

					const wake = yield* Deferred.make<void>();
					entry.wakeDeferred = wake;
					const waitDelayMs = entry.nextBackoffMs;
					entry.nextBackoffMs = Math.min(maxBackoffMs, entry.nextBackoffMs * 2);

					yield* Effect.raceFirst(clock.sleep(Duration.millis(waitDelayMs)), Deferred.await(wake));
					if (yield* Ref.get(closedRef)) return;
					const currentEntries = yield* Ref.get(entriesRef);
					const activeEntry = currentEntries.get(normalizedBaseUrl);
					if (!activeEntry) return;

					const nowMs = yield* clock.currentTimeMillis;
					activeEntry.lastProbeAtMs = nowMs;
					const probeOutcome = yield* probeOnce(activeEntry.probeUrl, activeEntry.headers);

					if (probeOutcome.ok) {
						const affectedThreadIds = [...activeEntry.affectedThreads];
						yield* Ref.update(entriesRef, (map) => {
							const next = new Map(map);
							next.delete(normalizedBaseUrl);
							return next;
						});
						yield* notifyRecovery({
							baseUrl: normalizedBaseUrl,
							recoveredAtMs: nowMs,
							affectedThreadIds,
						});
						return;
					}

					activeEntry.consecutiveFailures += 1;
					activeEntry.lastError = probeOutcome.detail;
				}
			});

		const clearOutage = (normalizedBaseUrl: string): Effect.Effect<void> =>
			Effect.gen(function* () {
				const map = yield* Ref.get(entriesRef);
				const existing = map.get(normalizedBaseUrl);
				if (!existing) return;
				yield* Ref.update(entriesRef, (prev) => {
					const next = new Map(prev);
					next.delete(normalizedBaseUrl);
					return next;
				});
				if (existing.wakeDeferred) {
					yield* Deferred.succeed(existing.wakeDeferred, undefined).pipe(Effect.ignore);
				}
				if (existing.fiber) {
					yield* Fiber.interrupt(existing.fiber).pipe(Effect.ignore);
				}
			});

		yield* Effect.addFinalizer(() =>
			Effect.gen(function* () {
				yield* Ref.set(closedRef, true);
				const current = yield* Ref.get(entriesRef);
				const fibers: Fiber.Fiber<void, never>[] = [];
				for (const entry of current.values()) {
					if (entry.fiber) fibers.push(entry.fiber);
				}
				yield* Ref.set(entriesRef, new Map());
				for (const fiber of fibers) {
					yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
				}
			}),
		);

		return {
			recordFailure: (input) =>
				Effect.gen(function* () {
					if (yield* Ref.get(closedRef)) return;
					const normalized = normalizeGatewayBaseUrl(input.baseUrl);
					const nowMs = yield* clock.currentTimeMillis;
					const map = yield* Ref.get(entriesRef);
					const existing = map.get(normalized);
					if (existing) {
						existing.consecutiveFailures += 1;
						if (input.message) existing.lastError = input.message;
						if (input.headers) existing.headers = input.headers;
						if (input.threadId) existing.affectedThreads.add(input.threadId);
						return;
					}
					const entry: MutableProbeEntry = {
						baseUrl: normalized,
						probeUrl: buildModelsProbeUrl(normalized),
						startedAtMs: nowMs,
						consecutiveFailures: 1,
						nextBackoffMs: initialBackoffMs,
						lastProbeAtMs: undefined,
						lastError: input.message,
						headers: input.headers,
						affectedThreads: new Set(input.threadId ? [input.threadId] : []),
						wakeDeferred: undefined,
						fiber: undefined,
					};
					yield* Ref.update(entriesRef, (prev) => {
						const next = new Map(prev);
						next.set(normalized, entry);
						return next;
					});
					const fiber = yield* runProbeLoop(normalized).pipe(Effect.forkIn(scope));
					entry.fiber = fiber;
				}),
			recordSuccess: (baseUrl) => clearOutage(normalizeGatewayBaseUrl(baseUrl)),
			registerAffectedThread: (baseUrl, threadId) =>
				Effect.gen(function* () {
					const normalized = normalizeGatewayBaseUrl(baseUrl);
					const map = yield* Ref.get(entriesRef);
					const existing = map.get(normalized);
					if (existing) existing.affectedThreads.add(threadId);
				}),
			askNow: (baseUrl) =>
				Effect.gen(function* () {
					const normalized = normalizeGatewayBaseUrl(baseUrl);
					const map = yield* Ref.get(entriesRef);
					const existing = map.get(normalized);
					if (!existing?.wakeDeferred) return false;
					yield* Deferred.succeed(existing.wakeDeferred, undefined).pipe(Effect.ignore);
					return true;
				}),
			isOutage: (baseUrl) =>
				Ref.get(entriesRef).pipe(Effect.map((map) => map.has(normalizeGatewayBaseUrl(baseUrl)))),
			status: (baseUrl) =>
				Ref.get(entriesRef).pipe(
					Effect.map((map) => {
						const entry = map.get(normalizeGatewayBaseUrl(baseUrl));
						return entry ? toPublicStatus(entry) : undefined;
					}),
				),
			snapshot: () =>
				Ref.get(entriesRef).pipe(Effect.map((map) => [...map.values()].map(toPublicStatus))),
		};
	});
}

export function GatewayOutageMonitorLive(
	config: GatewayOutageMonitorConfig = {},
): Layer.Layer<GatewayOutageMonitor> {
	return Layer.effect(GatewayOutageMonitor, makeGatewayOutageMonitor(config));
}

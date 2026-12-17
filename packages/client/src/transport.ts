import { canonicalJson } from "@hudson/protocol/canonical";
import {
	SSP_FEATURE_ACCOUNT_HALT_PROOF,
	SSP_FEATURE_CONVERSATION_FRESH_HEAD,
	SSP_FEATURE_EVENT_RULE_SPAWN,
	SSP_FEATURE_HARNESS_V1,
	sspFlowLimits,
	sspSessionDefaults,
} from "@hudson/protocol/ssp";
import {
	computeRetryDelayMs,
	createDeterministicRandom,
	type RetryPolicy,
} from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SynchronizedRef from "effect/SynchronizedRef";
import {
	LinkRefusalError,
	type LinkRefusalReason,
	SspCutoverError,
	TransportError,
} from "./errors.ts";

const SSP_WIRE_FEATURES = [
	"blob-range",
	"zstd",
	"projects",
	"terminal",
	"trace.v1",
	"diagnostics.v1",
	"computer.inspection.v1",
	SSP_FEATURE_CONVERSATION_FRESH_HEAD,
	SSP_FEATURE_EVENT_RULE_SPAWN,
	SSP_FEATURE_ACCOUNT_HALT_PROOF,
	SSP_FEATURE_HARNESS_V1,
] as const;

export type CarrierKind = "unix" | "ssh" | "lan" | "rtc" | "hub";

const CARRIER_PRIORITY: Readonly<Record<CarrierKind, number>> = {
	unix: 0,
	ssh: 1,
	lan: 2,
	rtc: 3,
	hub: 4,
};

const DIRECT_HEAD_START_MS = 500;
const PER_DIAL_TIMEOUT_MS = 10_000;
const CLEAN_CLOSE_RECONNECT_MS = 250;
const RECONNECT_HEALTHY_RESET_MS = 30_000;
const THREAD_HEADER_RECONNECT_GRACE_MS = 3_000;

const SILENCE_THRESHOLDS_MS = Object.freeze({
	direct: { warn: 15_000, dead: 30_000 },
	hub: { warn: 60_000, dead: 120_000 },
});

const WAKE_PROBE_TIMEOUT_MS = Object.freeze({
	localOrLongSuspend: 3_000,
	remote: 15_000,
});

const LINK_RECONNECT_POLICY: RetryPolicy = {
	kind: "exponential",
	initialMs: 500,
	factor: 2,
	capMs: 30_000,
	jitter: "full",
	maxAttempts: 5,
	resetAfterMs: RECONNECT_HEALTHY_RESET_MS,
};

export function clientFeaturesForCarrier(
	carrier: CarrierKind,
	extra: readonly string[] = [],
): readonly string[] {
	const set = new Set<string>([...SSP_WIRE_FEATURES, ...extra]);
	if (carrier === "ssh") {
		set.delete("zstd");
	}
	return Array.from(set).sort();
}

function intersectFeatures(
	clientFeatures: readonly string[],
	serverFeatures: readonly string[],
): ReadonlySet<string> {
	const serverSet = new Set(serverFeatures);
	const out = new Set<string>();
	for (const f of clientFeatures) {
		if (serverSet.has(f)) out.add(f);
	}
	return out;
}

export interface CarrierCandidate {
	readonly carrier: CarrierKind;
	readonly address: string;
	readonly hostId: string;
}

export interface OpenCarrierPort {
	readonly id: string;
	readonly carrier: CarrierKind;
	readonly address: string;
	readonly hostId: string;
	readonly close: () => Effect.Effect<void>;
	readonly ping?: (nonce: string) => Effect.Effect<string, TransportError>;
}

export type CarrierDialFn = (
	candidate: CarrierCandidate,
	signal: AbortSignal,
) => Effect.Effect<OpenCarrierPort, LinkRefusalError | TransportError>;

export type LinkState =
	| { readonly state: "idle" }
	| { readonly state: "connecting" }
	| {
			readonly state: "live";
			readonly carrier: CarrierKind;
			readonly address: string;
			readonly connectedAt: number;
			readonly rttMs: number | null;
	  }
	| {
			readonly state: "reconnecting";
			readonly attempt: number;
			readonly delayMs: number;
			readonly cleanClose: boolean;
	  }
	| {
			readonly state: "waiting";
			readonly reason: "daily_cap";
	  }
	| {
			readonly state: "blocked";
			readonly reason: LinkRefusalReason;
			readonly detail?: string;
	  }
	| { readonly state: "revoked"; readonly accountId: string };

export interface LinkAccountLatch {
	readonly accountId: string;
	readonly revoked: SubscriptionRef.SubscriptionRef<boolean>;
	readonly revoke: () => Effect.Effect<void>;
	readonly isRevoked: () => Effect.Effect<boolean>;
}

export function createLinkAccountLatch(accountId: string): Effect.Effect<LinkAccountLatch> {
	return SubscriptionRef.make(false).pipe(
		Effect.map((revoked) => ({
			accountId,
			revoked,
			revoke: () => SubscriptionRef.set(revoked, true),
			isRevoked: () => SubscriptionRef.get(revoked),
		})),
	);
}

const awaitRevocation = (latch: LinkAccountLatch): Effect.Effect<void> =>
	SubscriptionRef.changes(latch.revoked).pipe(
		Stream.filter((revoked) => revoked),
		Stream.runHead,
		Effect.asVoid,
	);

type RaceOutcome =
	| { readonly kind: "connected"; readonly port: OpenCarrierPort }
	| { readonly kind: "refused"; readonly error: LinkRefusalError }
	| { readonly kind: "exhausted"; readonly lastError: TransportError | LinkRefusalError | null };

interface RaceDialOptions {
	readonly candidates: readonly CarrierCandidate[];
	readonly dial: CarrierDialFn;
	readonly hubUplinkLive: boolean;
	readonly hostHubOnline: boolean;
	readonly cooldownUntilByKey?: ReadonlyMap<string, number>;
	readonly directHeadStartMs?: number;
	readonly perDialTimeoutMs?: number;
	readonly accountLatch?: LinkAccountLatch;
}

function cooldownKey(carrier: CarrierKind, address: string): string {
	return `${carrier}:${address}`;
}

function filterCandidates(
	candidates: readonly CarrierCandidate[],
	options: {
		readonly hubUplinkLive: boolean;
		readonly hostHubOnline: boolean;
		readonly cooldownUntilByKey?: ReadonlyMap<string, number>;
		readonly nowMs: number;
	},
): {
	readonly direct: readonly CarrierCandidate[];
	readonly hub: readonly CarrierCandidate[];
} {
	const direct: CarrierCandidate[] = [];
	const hub: CarrierCandidate[] = [];
	for (const candidate of candidates) {
		if (candidate.carrier === "hub") {
			if (options.hubUplinkLive && options.hostHubOnline) {
				hub.push(candidate);
			}
			continue;
		}
		if (candidate.carrier === "lan" || candidate.carrier === "rtc") {
			const until = options.cooldownUntilByKey?.get(
				cooldownKey(candidate.carrier, candidate.address),
			);
			if (until !== undefined && until > options.nowMs) {
				continue;
			}
		}
		direct.push(candidate);
	}
	direct.sort((a, b) => CARRIER_PRIORITY[a.carrier] - CARRIER_PRIORITY[b.carrier]);
	return { direct, hub };
}

export function raceCarrierCandidates(
	options: RaceDialOptions,
): Effect.Effect<OpenCarrierPort, LinkRefusalError | TransportError, Scope.Scope> {
	return Effect.gen(function* () {
		if (options.accountLatch && (yield* options.accountLatch.isRevoked())) {
			return yield* Effect.fail(
				new LinkRefusalError({
					reason: "revoked",
					message: `Account ${options.accountLatch.accountId} is revoked`,
					terminal: true,
				}),
			);
		}
		const nowMs = yield* Clock.currentTimeMillis;
		const { direct, hub } = filterCandidates(options.candidates, {
			hubUplinkLive: options.hubUplinkLive,
			hostHubOnline: options.hostHubOnline,
			...(options.cooldownUntilByKey !== undefined
				? { cooldownUntilByKey: options.cooldownUntilByKey }
				: {}),
			nowMs,
		});
		if (direct.length === 0 && hub.length === 0) {
			return yield* Effect.fail(
				new TransportError({
					code: "no_candidates",
					message: "No eligible transport candidates available",
					retryable: true,
				}),
			);
		}

		// invariant(BP05-2.1/H6): explicit scoped fibers + Deferred + active counter; never Effect.raceFirst
		const outcome = yield* Deferred.make<RaceOutcome>();
		const directDoneSignal = yield* Deferred.make<void>();
		const activeRef = yield* Ref.make((direct.length > 0 ? 1 : 0) + (hub.length > 0 ? 1 : 0));
		const lastErrorRef = yield* Ref.make<TransportError | LinkRefusalError | null>(null);
		const raceStateRef = yield* Ref.make<{
			readonly settled: boolean;
			readonly winner: OpenCarrierPort | null;
			readonly openPorts: ReadonlySet<OpenCarrierPort>;
		}>({ settled: false, winner: null, openPorts: new Set() });
		const headStartMs = options.directHeadStartMs ?? DIRECT_HEAD_START_MS;
		const dialTimeoutMs = options.perDialTimeoutMs ?? PER_DIAL_TIMEOUT_MS;
		const controllers: AbortController[] = [];

		const closeTrackedPort = (port: OpenCarrierPort): Effect.Effect<void> =>
			Effect.gen(function* () {
				const removed = yield* Ref.modify(raceStateRef, (s) => {
					if (!s.openPorts.has(port)) return [false, s] as const;
					const next = new Set(s.openPorts);
					next.delete(port);
					return [true, { ...s, openPorts: next }] as const;
				});
				if (removed) {
					yield* port.close().pipe(Effect.ignore);
				}
			});

		const tryWinPort = (port: OpenCarrierPort): Effect.Effect<void> =>
			Effect.gen(function* () {
				const won = yield* Ref.modify(raceStateRef, (s) => {
					if (s.settled) return [false, s] as const;
					const nextPorts = new Set(s.openPorts);
					nextPorts.delete(port);
					return [true, { settled: true, winner: port, openPorts: nextPorts }] as const;
				});
				if (!won) {
					yield* closeTrackedPort(port);
					yield* port.close().pipe(Effect.ignore);
					return;
				}
				const settled = yield* Deferred.succeed(outcome, { kind: "connected", port });
				if (!settled) {
					yield* port.close().pipe(Effect.ignore);
				}
			});

		const finishBranch = (): Effect.Effect<void> =>
			Effect.gen(function* () {
				const remaining = yield* Ref.updateAndGet(activeRef, (n) => n - 1);
				if (remaining <= 0) {
					const lastError = yield* Ref.get(lastErrorRef);
					yield* Ref.update(raceStateRef, (s) => ({ ...s, settled: true }));
					yield* Deferred.succeed(outcome, { kind: "exhausted", lastError });
				}
			});

		const dialOne = (
			candidate: CarrierCandidate,
		): Effect.Effect<OpenCarrierPort, LinkRefusalError | TransportError> =>
			Effect.gen(function* () {
				const controller = new AbortController();
				controllers.push(controller);
				const dialResult =
					yield* Deferred.make<Exit.Exit<OpenCarrierPort, LinkRefusalError | TransportError>>();
				yield* Effect.forkDetach(
					Effect.uninterruptible(
						Effect.exit(options.dial(candidate, controller.signal)).pipe(
							Effect.flatMap((exit) =>
								Effect.gen(function* () {
									if (Exit.isSuccess(exit)) {
										const port = exit.value;
										// invariant(BP05-2.1/H6): atomically register port or close uninterruptibly so a late native dial resolving after win/abort never leaks
										const shouldClose = yield* Ref.modify(raceStateRef, (s) => {
											if (s.settled || controller.signal.aborted) {
												return [true, s] as const;
											}
											const nextPorts = new Set(s.openPorts);
											nextPorts.add(port);
											return [false, { ...s, openPorts: nextPorts }] as const;
										});
										if (shouldClose) {
											yield* port.close().pipe(Effect.ignore);
											return;
										}
									}
									yield* Deferred.succeed(dialResult, exit);
								}),
							),
						),
					),
				);
				const timed = yield* Deferred.await(dialResult).pipe(
					Effect.timeoutOption(Duration.millis(dialTimeoutMs)),
					Effect.onInterrupt(() =>
						Effect.sync(() => {
							controller.abort(new Error("dial cancelled"));
						}),
					),
				);
				if (Option.isNone(timed)) {
					controller.abort(new Error("dial timeout"));
					return yield* Effect.fail(
						new TransportError({
							code: "dial_timeout",
							message: `Dial timeout after ${dialTimeoutMs}ms on ${candidate.carrier}`,
							retryable: true,
							carrier: candidate.carrier,
							hostId: candidate.hostId,
						}),
					);
				}
				return yield* timed.value;
			});

		const fibers: Fiber.Fiber<void, never>[] = [];

		if (options.accountLatch) {
			const latch = options.accountLatch;
			const revFiber = yield* Effect.forkScoped(
				Effect.gen(function* () {
					yield* awaitRevocation(latch);
					yield* Ref.update(raceStateRef, (s) => ({ ...s, settled: true }));
					yield* Deferred.succeed(outcome, {
						kind: "refused",
						error: new LinkRefusalError({
							reason: "revoked",
							message: `Account ${latch.accountId} revoked during dial`,
							terminal: true,
						}),
					});
				}),
			);
			fibers.push(revFiber);
		}

		if (direct.length > 0) {
			const directFiber = yield* Effect.forkScoped(
				Effect.gen(function* () {
					for (const candidate of direct) {
						const exit = yield* Effect.exit(dialOne(candidate));
						if (Exit.isSuccess(exit)) {
							yield* tryWinPort(exit.value);
							return;
						}
						const failOpt = Option.getOrUndefined(Exit.findErrorOption(exit));
						if (failOpt instanceof LinkRefusalError && failOpt.terminal) {
							yield* Ref.update(raceStateRef, (s) => ({ ...s, settled: true }));
							yield* Deferred.succeed(outcome, { kind: "refused", error: failOpt });
							return;
						}
						if (failOpt) {
							yield* Ref.set(lastErrorRef, failOpt);
						}
					}
					yield* Deferred.succeed(directDoneSignal, undefined);
					yield* finishBranch();
				}),
			);
			fibers.push(directFiber);
		} else {
			yield* Deferred.succeed(directDoneSignal, undefined);
		}

		if (hub.length > 0) {
			const hubFiber = yield* Effect.forkScoped(
				Effect.gen(function* () {
					if (direct.length > 0 && headStartMs > 0) {
						const timerFiber = yield* Effect.forkScoped(
							Effect.sleep(Duration.millis(headStartMs)).pipe(
								Effect.flatMap(() => Deferred.succeed(directDoneSignal, undefined)),
								Effect.asVoid,
							),
						);
						yield* Deferred.await(directDoneSignal);
						yield* Fiber.interrupt(timerFiber);
					}
					if (yield* Deferred.isDone(outcome)) {
						yield* finishBranch();
						return;
					}
					for (const candidate of hub) {
						const exit = yield* Effect.exit(dialOne(candidate));
						if (Exit.isSuccess(exit)) {
							yield* tryWinPort(exit.value);
							return;
						}
						const failOpt = Option.getOrUndefined(Exit.findErrorOption(exit));
						if (failOpt instanceof LinkRefusalError && failOpt.terminal) {
							yield* Ref.update(raceStateRef, (s) => ({ ...s, settled: true }));
							yield* Deferred.succeed(outcome, { kind: "refused", error: failOpt });
							return;
						}
						if (failOpt) {
							yield* Ref.set(lastErrorRef, failOpt);
						}
					}
					yield* finishBranch();
				}),
			);
			fibers.push(hubFiber);
		}

		const result = yield* Deferred.await(outcome);
		const winnerPort = result.kind === "connected" ? result.port : null;
		const openedPorts = yield* Ref.modify(
			raceStateRef,
			(s) =>
				[
					Array.from(s.openPorts),
					{
						settled: true,
						winner: winnerPort ?? s.winner,
						openPorts: new Set<OpenCarrierPort>(),
					},
				] as const,
		);
		for (const c of controllers) {
			c.abort(new Error("race settled"));
		}
		for (const f of fibers) {
			yield* Fiber.interrupt(f);
		}
		for (const port of openedPorts) {
			if (port !== winnerPort) {
				yield* port.close().pipe(Effect.ignore);
			}
		}

		if (result.kind === "connected") {
			return result.port;
		}
		if (result.kind === "refused") {
			return yield* Effect.fail(result.error);
		}
		return yield* Effect.fail(
			result.lastError ??
				new TransportError({
					code: "candidates_exhausted",
					message: "All transport candidates exhausted",
					retryable: true,
				}),
		);
	});
}

interface HostLinkConfig {
	readonly hostId: string;
	readonly dial: CarrierDialFn;
	readonly accountLatch: LinkAccountLatch;
	readonly randomSeed?: number;
	readonly directHeadStartMs?: number;
	readonly perDialTimeoutMs?: number;
}

interface HostLinkService {
	readonly hostId: string;
	readonly status: SubscriptionRef.SubscriptionRef<LinkState>;
	readonly currentPort: () => Effect.Effect<OpenCarrierPort | null>;
	readonly connect: (
		candidates: readonly CarrierCandidate[],
		options?: { readonly hubUplinkLive?: boolean; readonly hostHubOnline?: boolean },
	) => Effect.Effect<OpenCarrierPort, LinkRefusalError | TransportError, Scope.Scope>;
	readonly recordDisconnect: (cleanClose: boolean) => Effect.Effect<LinkState>;
	readonly recordCooldown: (
		carrier: "lan" | "rtc",
		address: string,
		durationMs: number,
	) => Effect.Effect<void>;
	readonly probeLiveness: (
		mode: "local" | "long_suspend" | "remote",
		nonce: string,
	) => Effect.Effect<{ readonly alive: boolean; readonly rttMs: number | null }, TransportError>;
	readonly silenceState: (lastInboundAtMs: number) => Effect.Effect<"healthy" | "warn" | "dead">;
	readonly upgradeRoute: (
		betterCandidates: readonly CarrierCandidate[],
		resume: (port: OpenCarrierPort, signal: AbortSignal) => Effect.Effect<void, TransportError>,
		deadlineMs: number,
	) => Effect.Effect<boolean, never, Scope.Scope>;
	readonly close: () => Effect.Effect<void>;
}

export function createHostLink(
	config: HostLinkConfig,
): Effect.Effect<HostLinkService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const status = yield* SubscriptionRef.make<LinkState>({ state: "idle" });
		const portRef = yield* SynchronizedRef.make<OpenCarrierPort | null>(null);
		const cooldownRef = yield* Ref.make<Map<string, number>>(new Map());
		const attemptRef = yield* Ref.make(0);
		const connectedAtRef = yield* Ref.make<number | null>(null);
		const rand = createDeterministicRandom(config.randomSeed ?? 42);

		const closeCurrent = SynchronizedRef.modifyEffect(portRef, (existing) =>
			Effect.gen(function* () {
				if (existing) {
					yield* existing.close().pipe(Effect.ignore);
				}
				return [undefined, null] as const;
			}),
		);

		const publishPortIfNotRevoked = (port: OpenCarrierPort): Effect.Effect<boolean> =>
			// invariant(BP05-2.1): keep port swap and previous/replacement closure uninterruptible so interrupting connect mid-close never leaks an open port
			Effect.uninterruptible(
				Effect.gen(function* () {
					const previous = yield* SynchronizedRef.getAndSet(portRef, null);
					if (previous) {
						yield* previous.close().pipe(Effect.ignore);
					}
					if (yield* config.accountLatch.isRevoked()) {
						yield* port.close().pipe(Effect.ignore);
						yield* SubscriptionRef.set(status, {
							state: "revoked",
							accountId: config.accountLatch.accountId,
						});
						return false;
					}
					return yield* SynchronizedRef.modifyEffect(portRef, (concurrent) =>
						Effect.gen(function* () {
							if (concurrent) {
								yield* concurrent.close().pipe(Effect.ignore);
							}
							if (yield* config.accountLatch.isRevoked()) {
								yield* port.close().pipe(Effect.ignore);
								yield* SubscriptionRef.set(status, {
									state: "revoked",
									accountId: config.accountLatch.accountId,
								});
								return [false, null] as const;
							}
							const now = yield* Clock.currentTimeMillis;
							yield* Ref.set(connectedAtRef, now);
							yield* SubscriptionRef.set(status, {
								state: "live",
								carrier: port.carrier,
								address: port.address,
								connectedAt: now,
								rttMs: null,
							});
							return [true, port] as const;
						}),
					);
				}),
			);

		yield* Effect.addFinalizer(() => closeCurrent);

		const watchRevocation = yield* Effect.forkScoped(
			Effect.gen(function* () {
				yield* awaitRevocation(config.accountLatch);
				yield* SynchronizedRef.modifyEffect(portRef, (existing) =>
					Effect.gen(function* () {
						if (existing) {
							yield* existing.close().pipe(Effect.ignore);
						}
						yield* SubscriptionRef.set(status, {
							state: "revoked",
							accountId: config.accountLatch.accountId,
						});
						return [undefined, null] as const;
					}),
				);
			}),
		);
		yield* Effect.addFinalizer(() => Fiber.interrupt(watchRevocation));

		const service: HostLinkService = {
			hostId: config.hostId,
			status,
			currentPort: () => SynchronizedRef.get(portRef),
			recordCooldown: (carrier, address, durationMs) =>
				Clock.currentTimeMillis.pipe(
					Effect.flatMap((now) =>
						Ref.update(cooldownRef, (map) => {
							const next = new Map(map);
							next.set(cooldownKey(carrier, address), now + durationMs);
							return next;
						}),
					),
				),
			connect: (candidates, opts) =>
				Effect.gen(function* () {
					if (yield* config.accountLatch.isRevoked()) {
						const err = new LinkRefusalError({
							reason: "revoked",
							message: `Account ${config.accountLatch.accountId} revoked`,
							terminal: true,
							hostId: config.hostId,
						});
						yield* SubscriptionRef.set(status, {
							state: "revoked",
							accountId: config.accountLatch.accountId,
						});
						return yield* Effect.fail(err);
					}
					yield* SubscriptionRef.set(status, { state: "connecting" });
					const cooldowns = yield* Ref.get(cooldownRef);
					const exit = yield* Effect.exit(
						raceCarrierCandidates({
							candidates,
							dial: config.dial,
							hubUplinkLive: opts?.hubUplinkLive ?? true,
							hostHubOnline: opts?.hostHubOnline ?? true,
							cooldownUntilByKey: cooldowns,
							...(config.directHeadStartMs !== undefined
								? { directHeadStartMs: config.directHeadStartMs }
								: {}),
							...(config.perDialTimeoutMs !== undefined
								? { perDialTimeoutMs: config.perDialTimeoutMs }
								: {}),
							accountLatch: config.accountLatch,
						}),
					);
					if (Exit.isSuccess(exit)) {
						const port = exit.value;
						const published = yield* publishPortIfNotRevoked(port);
						if (!published) {
							return yield* Effect.fail(
								new LinkRefusalError({
									reason: "revoked",
									message: `Account ${config.accountLatch.accountId} revoked before link publish`,
									terminal: true,
									hostId: config.hostId,
								}),
							);
						}
						return port;
					}
					const err = Option.getOrUndefined(Exit.findErrorOption(exit));
					if (err instanceof LinkRefusalError && err.terminal) {
						if (err.reason === "daily_cap") {
							yield* SubscriptionRef.set(status, { state: "waiting", reason: "daily_cap" });
						} else if (err.reason === "revoked") {
							yield* SubscriptionRef.set(status, {
								state: "revoked",
								accountId: config.accountLatch.accountId,
							});
						} else {
							yield* SubscriptionRef.set(status, {
								state: "blocked",
								reason: err.reason,
								...(err.detail !== undefined ? { detail: err.detail } : {}),
							});
						}
						return yield* Effect.fail(err);
					}
					const nextAttempt = yield* Ref.updateAndGet(attemptRef, (n) => Math.min(n + 1, 5));
					const delayMs = computeRetryDelayMs(
						LINK_RECONNECT_POLICY,
						{ attempt: nextAttempt },
						rand,
					);
					yield* SubscriptionRef.set(status, {
						state: "reconnecting",
						attempt: nextAttempt,
						delayMs,
						cleanClose: false,
					});
					return yield* Effect.fail(
						err ??
							new TransportError({
								code: "connect_failed",
								message: "Connection attempt exhausted",
								retryable: true,
								hostId: config.hostId,
							}),
					);
				}),
			recordDisconnect: (cleanClose) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					const connectedAt = yield* Ref.getAndSet(connectedAtRef, null);
					yield* closeCurrent;
					const healthyForMs = connectedAt !== null ? Math.max(0, now - connectedAt) : 0;
					if (healthyForMs >= RECONNECT_HEALTHY_RESET_MS) {
						yield* Ref.set(attemptRef, 0);
					}
					const attempt = yield* Ref.updateAndGet(attemptRef, (n) => Math.min(n + 1, 5));
					const delayMs = cleanClose
						? CLEAN_CLOSE_RECONNECT_MS
						: computeRetryDelayMs(LINK_RECONNECT_POLICY, { attempt, healthyForMs }, rand);
					const nextState: LinkState = {
						state: "reconnecting",
						attempt,
						delayMs,
						cleanClose,
					};
					yield* SubscriptionRef.set(status, nextState);
					return nextState;
				}),
			probeLiveness: (mode, nonce) =>
				Effect.gen(function* () {
					const port = yield* SynchronizedRef.get(portRef);
					if (!port?.ping) {
						return { alive: false, rttMs: null };
					}
					const timeoutMs =
						mode === "remote"
							? WAKE_PROBE_TIMEOUT_MS.remote
							: WAKE_PROBE_TIMEOUT_MS.localOrLongSuspend;
					const started = yield* Clock.currentTimeMillis;
					const reply = yield* port
						.ping(nonce)
						.pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
					if (Option.isNone(reply) || reply.value !== nonce) {
						return { alive: false, rttMs: null };
					}
					const rttMs = Math.max(0, (yield* Clock.currentTimeMillis) - started);
					const cur = yield* SubscriptionRef.get(status);
					if (cur.state === "live") {
						yield* SubscriptionRef.set(status, { ...cur, rttMs });
					}
					return { alive: true, rttMs };
				}),
			silenceState: (lastInboundAtMs) =>
				Effect.gen(function* () {
					const now = yield* Clock.currentTimeMillis;
					const port = yield* SynchronizedRef.get(portRef);
					const elapsed = Math.max(0, now - lastInboundAtMs);
					const thresholds =
						port?.carrier === "hub" ? SILENCE_THRESHOLDS_MS.hub : SILENCE_THRESHOLDS_MS.direct;
					if (elapsed >= thresholds.dead) return "dead";
					if (elapsed >= thresholds.warn) return "warn";
					return "healthy";
				}),
			upgradeRoute: (betterCandidates, resume, deadlineMs) =>
				Effect.gen(function* () {
					const active = yield* SynchronizedRef.get(portRef);
					if (!active) return false;
					const strictlyBetter = betterCandidates.filter(
						(c) => CARRIER_PRIORITY[c.carrier] < CARRIER_PRIORITY[active.carrier],
					);
					if (strictlyBetter.length === 0) return false;
					const dialExit = yield* Effect.exit(
						raceCarrierCandidates({
							candidates: strictlyBetter,
							dial: config.dial,
							hubUplinkLive: false,
							hostHubOnline: false,
							accountLatch: config.accountLatch,
							perDialTimeoutMs: deadlineMs,
						}),
					);
					if (Exit.isFailure(dialExit)) {
						return false;
					}
					const candidate = dialExit.value;
					const controller = new AbortController();
					const resumeResult = yield* Effect.exit(
						resume(candidate, controller.signal).pipe(
							Effect.timeoutOption(Duration.millis(deadlineMs)),
						),
					);
					if (Exit.isFailure(resumeResult) || Option.isNone(resumeResult.value)) {
						controller.abort(new Error("upgrade failed"));
						yield* candidate.close().pipe(Effect.ignore);
						return false;
					}
					return yield* publishPortIfNotRevoked(candidate);
				}),
			close: () => closeCurrent,
		};
		return service;
	});
}

type ThreadHeaderLinkDisplay = "connecting" | "live" | "reconnecting" | "offline" | "blocked";

export function observeThreadHeader(
	initial: LinkState,
	changes: SubscriptionRef.SubscriptionRef<LinkState>,
): Effect.Effect<
	{
		readonly display: SubscriptionRef.SubscriptionRef<ThreadHeaderLinkDisplay>;
		readonly pushState: (next: LinkState) => Effect.Effect<void>;
	},
	never,
	Scope.Scope
> {
	return Effect.gen(function* () {
		const mapImmediate = (s: LinkState): ThreadHeaderLinkDisplay => {
			if (s.state === "live") return "live";
			if (s.state === "blocked" || s.state === "revoked" || s.state === "waiting") return "blocked";
			if (s.state === "connecting") return "connecting";
			if (s.state === "reconnecting") return "reconnecting";
			return "offline";
		};
		const display = yield* SubscriptionRef.make<ThreadHeaderLinkDisplay>(mapImmediate(initial));
		const hadLiveRef = yield* Ref.make(initial.state === "live");
		const graceFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
		const scope = yield* Effect.scope;

		const clearGrace = Effect.gen(function* () {
			const f = yield* Ref.getAndSet(graceFiberRef, null);
			if (f) yield* Fiber.interrupt(f);
		});
		yield* Effect.addFinalizer(() => clearGrace);

		const pushState = (next: LinkState): Effect.Effect<void> =>
			Effect.gen(function* () {
				yield* SubscriptionRef.set(changes, next);
				if (next.state === "live") {
					yield* clearGrace;
					yield* Ref.set(hadLiveRef, true);
					yield* SubscriptionRef.set(display, "live");
					return;
				}
				if (next.state === "blocked" || next.state === "revoked" || next.state === "waiting") {
					yield* clearGrace;
					yield* SubscriptionRef.set(display, "blocked");
					return;
				}
				const hadLive = yield* Ref.get(hadLiveRef);
				if (hadLive && (next.state === "reconnecting" || next.state === "connecting")) {
					const existingGrace = yield* Ref.get(graceFiberRef);
					if (!existingGrace) {
						const fiber = yield* Effect.forkIn(
							Effect.sleep(Duration.millis(THREAD_HEADER_RECONNECT_GRACE_MS)).pipe(
								Effect.flatMap(() => SubscriptionRef.set(display, "reconnecting")),
							),
							scope,
						);
						yield* Ref.set(graceFiberRef, fiber);
					}
					return;
				}
				yield* clearGrace;
				yield* SubscriptionRef.set(display, mapImmediate(next));
			});

		return { display, pushState };
	});
}

interface HostLinkRegistryService {
	readonly accountLatch: LinkAccountLatch;
	readonly getOrCreate: (
		hostId: string,
		dial: CarrierDialFn,
	) => Effect.Effect<HostLinkService, never, Scope.Scope>;
	readonly get: (hostId: string) => Effect.Effect<HostLinkService | undefined>;
	readonly revokeAccount: () => Effect.Effect<void>;
}

export function createHostLinkRegistry(
	accountId: string,
): Effect.Effect<HostLinkRegistryService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const accountLatch = yield* createLinkAccountLatch(accountId);
		const linksRef = yield* Ref.make<Map<string, HostLinkService>>(new Map());
		const service: HostLinkRegistryService = {
			accountLatch,
			getOrCreate: (hostId, dial) =>
				Effect.gen(function* () {
					const existing = (yield* Ref.get(linksRef)).get(hostId);
					if (existing) return existing;
					const created = yield* createHostLink({ hostId, dial, accountLatch });
					yield* Ref.update(linksRef, (m) => {
						const next = new Map(m);
						next.set(hostId, created);
						return next;
					});
					return created;
				}),
			get: (hostId) => Ref.get(linksRef).pipe(Effect.map((m) => m.get(hostId))),
			revokeAccount: () =>
				Effect.gen(function* () {
					yield* accountLatch.revoke();
					const links = Array.from((yield* Ref.get(linksRef)).values());
					for (const link of links) {
						yield* link.close();
						yield* SubscriptionRef.set(link.status, { state: "revoked", accountId });
					}
				}),
		};
		return service;
	});
}

type HubConnectionState =
	| "none"
	| "connecting"
	| "live"
	| "reconnecting"
	| "blocked-update-required"
	| "signed-out";

type HubRouteRefusalCode = "offline" | "not_enrolled" | "capacity" | "revoked" | "fenced";

interface HubWirePort {
	readonly sendBinary: (bytes: Uint8Array) => Effect.Effect<void, TransportError>;
	readonly handshakeHello: () => Effect.Effect<
		{
			readonly accountId: string;
			readonly nonce: string;
			readonly features: readonly string[];
			readonly minClientVersion?: string;
		},
		TransportError | LinkRefusalError
	>;
	readonly authenticate: (
		signedNonce: string,
	) => Effect.Effect<
		{ readonly ready: true; readonly features: readonly string[] },
		TransportError | LinkRefusalError
	>;
	readonly close: () => Effect.Effect<void>;
}

interface HubRouteChannel {
	readonly routeId: number;
	readonly hostId: string;
	readonly authenticated: boolean;
	readonly sendData: (bytes: Uint8Array) => Effect.Effect<void, TransportError>;
	readonly markNoiseAuthenticated: () => Effect.Effect<readonly Uint8Array[]>;
	readonly refuse: (code: HubRouteRefusalCode) => Effect.Effect<void>;
}

interface HubConnectionService {
	readonly state: SubscriptionRef.SubscriptionRef<HubConnectionState>;
	readonly negotiatedFeatures: () => Effect.Effect<ReadonlySet<string>>;
	readonly connect: (
		port: HubWirePort,
		signNonce: (nonce: string) => Effect.Effect<string>,
	) => Effect.Effect<void, LinkRefusalError | TransportError>;
	readonly sendBinarySerialized: (bytes: Uint8Array) => Effect.Effect<void, TransportError>;
	readonly openRoute: (
		hostId: string,
		noiseOpenFrame: Uint8Array,
	) => Effect.Effect<HubRouteChannel, LinkRefusalError | TransportError>;
	readonly sendRtcSignal: (
		hostId: string,
		payload: Uint8Array,
	) => Effect.Effect<void, TransportError>;
	readonly signOut: () => Effect.Effect<void>;
}

export function createHubConnection(
	expectedAccountId: string,
	accountLatch: LinkAccountLatch,
): Effect.Effect<HubConnectionService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const state = yield* SubscriptionRef.make<HubConnectionState>("none");
		const portRef = yield* Ref.make<HubWirePort | null>(null);
		const featuresRef = yield* Ref.make<ReadonlySet<string>>(new Set());
		const writeSem = Semaphore.makeUnsafe(1);
		const nextRouteIdRef = yield* Ref.make(1);

		const watchRevocation = yield* Effect.forkScoped(
			Effect.gen(function* () {
				yield* awaitRevocation(accountLatch);
				const p = yield* Ref.getAndSet(portRef, null);
				if (p) yield* p.close().pipe(Effect.ignore);
				yield* SubscriptionRef.set(state, "signed-out");
			}),
		);
		yield* Effect.addFinalizer(() => Fiber.interrupt(watchRevocation));

		const sendBinarySerialized = (bytes: Uint8Array): Effect.Effect<void, TransportError> =>
			writeSem.withPermits(1)(
				Effect.gen(function* () {
					const port = yield* Ref.get(portRef);
					if (!port) {
						return yield* Effect.fail(
							new TransportError({
								code: "hub_disconnected",
								message: "Hub connection is not open",
								retryable: true,
							}),
						);
					}
					yield* port.sendBinary(bytes);
				}),
			);

		const service: HubConnectionService = {
			state,
			negotiatedFeatures: () => Ref.get(featuresRef),
			connect: (port, signNonce) =>
				Effect.gen(function* () {
					if (yield* accountLatch.isRevoked()) {
						yield* SubscriptionRef.set(state, "signed-out");
						return yield* Effect.fail(
							new LinkRefusalError({
								reason: "revoked",
								message: "Account revoked",
								terminal: true,
							}),
						);
					}
					yield* SubscriptionRef.set(state, "connecting");
					const helloExit = yield* Effect.exit(port.handshakeHello());
					if (Exit.isFailure(helloExit)) {
						const err = Option.getOrUndefined(Exit.findErrorOption(helloExit));
						if (err instanceof LinkRefusalError && err.reason === "client_update_required") {
							yield* SubscriptionRef.set(state, "blocked-update-required");
							return yield* Effect.fail(err);
						}
						yield* SubscriptionRef.set(state, "reconnecting");
						return yield* Effect.fail(
							err ??
								new TransportError({
									code: "hub_hello_failed",
									message: "Hub HELLO failed",
									retryable: true,
								}),
						);
					}
					const hello = helloExit.value;
					if (hello.accountId !== expectedAccountId) {
						yield* port.close().pipe(Effect.ignore);
						yield* SubscriptionRef.set(state, "signed-out");
						return yield* Effect.fail(
							new LinkRefusalError({
								reason: "revoked",
								message: "Hub HELLO account mismatch",
								terminal: true,
							}),
						);
					}
					if (yield* accountLatch.isRevoked()) {
						yield* port.close().pipe(Effect.ignore);
						yield* SubscriptionRef.set(state, "signed-out");
						return yield* Effect.fail(
							new LinkRefusalError({
								reason: "revoked",
								message: "Account revoked before Hub authentication",
								terminal: true,
							}),
						);
					}
					const signature = yield* signNonce(hello.nonce);
					if (yield* accountLatch.isRevoked()) {
						yield* port.close().pipe(Effect.ignore);
						yield* SubscriptionRef.set(state, "signed-out");
						return yield* Effect.fail(
							new LinkRefusalError({
								reason: "revoked",
								message: "Account revoked during Hub signing",
								terminal: true,
							}),
						);
					}
					const auth = yield* port.authenticate(signature);
					// invariant(BP05-2.1): recheck account revocation after auth completes and before publishing Hub port as live
					if (yield* accountLatch.isRevoked()) {
						yield* port.close().pipe(Effect.ignore);
						yield* SubscriptionRef.set(state, "signed-out");
						return yield* Effect.fail(
							new LinkRefusalError({
								reason: "revoked",
								message: "Account revoked during Hub authentication",
								terminal: true,
							}),
						);
					}
					yield* Ref.set(portRef, port);
					yield* Ref.set(featuresRef, new Set(auth.features));
					yield* SubscriptionRef.set(state, "live");
				}),
			sendBinarySerialized,
			openRoute: (hostId, noiseOpenFrame) =>
				Effect.gen(function* () {
					const routeId = yield* Ref.getAndUpdate(nextRouteIdRef, (n) => n + 1);
					const authenticatedRef = yield* Ref.make(false);
					const pendingRef = yield* Ref.make<Uint8Array[]>([]);
					const refusedRef = yield* Ref.make<HubRouteRefusalCode | null>(null);
					yield* sendBinarySerialized(noiseOpenFrame);

					const channel: HubRouteChannel = {
						routeId,
						hostId,
						get authenticated() {
							return false;
						},
						sendData: (bytes) =>
							Effect.gen(function* () {
								const refused = yield* Ref.get(refusedRef);
								if (refused !== null) {
									return yield* Effect.fail(
										new TransportError({
											code: `hub_route_${refused}`,
											message: `Hub route refused: ${refused}`,
											retryable: refused === "offline" || refused === "capacity",
											hostId,
										}),
									);
								}
								// invariant(BP05-2.1): queue data frames until authenticated Noise DATA handshake completes, never on mere OPENED
								if (!(yield* Ref.get(authenticatedRef))) {
									yield* Ref.update(pendingRef, (q) => [...q, bytes]);
									return;
								}
								yield* sendBinarySerialized(bytes);
							}),
						markNoiseAuthenticated: () =>
							Effect.gen(function* () {
								yield* Ref.set(authenticatedRef, true);
								const queued = yield* Ref.getAndSet(pendingRef, []);
								for (const frame of queued) {
									yield* sendBinarySerialized(frame).pipe(Effect.ignore);
								}
								return queued;
							}),
						refuse: (code) =>
							Effect.gen(function* () {
								yield* Ref.set(refusedRef, code);
								yield* Ref.set(pendingRef, []);
							}),
					};
					return channel;
				}),
			sendRtcSignal: (hostId, payload) =>
				Effect.gen(function* () {
					const features = yield* Ref.get(featuresRef);
					if (!features.has("rtc")) {
						return yield* Effect.fail(
							new TransportError({
								code: "rtc_not_negotiated",
								message: "Hub connection did not negotiate rtc feature",
								retryable: false,
								hostId,
							}),
						);
					}
					yield* sendBinarySerialized(payload);
				}),
			signOut: () =>
				Effect.gen(function* () {
					const p = yield* Ref.getAndSet(portRef, null);
					if (p) yield* p.close().pipe(Effect.ignore);
					yield* Ref.set(featuresRef, new Set());
					yield* SubscriptionRef.set(state, "signed-out");
				}),
		};
		return service;
	});
}

export type SspSubFrame =
	| {
			readonly kind: "SNAP";
			readonly sid: number;
			readonly seq: number;
			readonly state: unknown;
			readonly stale?: boolean;
			readonly cursor?: string;
	  }
	| {
			readonly kind: "UPDATE";
			readonly sid: number;
			readonly seq: number;
			readonly delta: unknown;
			readonly cursor?: string;
	  }
	| {
			readonly kind: "CONTINUED";
			readonly sid: number;
			readonly seq: number;
	  }
	| {
			readonly kind: "END";
			readonly sid: number;
			readonly seq: number;
			readonly reason?: string;
	  };

export interface SspWireAdapter {
	readonly id: string;
	readonly carrier: CarrierKind;
	readonly hello: (
		clientHelloBytes: string,
		features: readonly string[],
	) => Effect.Effect<
		{ readonly features: readonly string[]; readonly maxCalls: number },
		TransportError
	>;
	readonly subscribe: (
		sid: number,
		topic: string,
		cursor: string | null,
		sparse: boolean,
	) => Effect.Effect<void, TransportError>;
	readonly unsubscribe: (sid: number) => Effect.Effect<void, TransportError>;
	readonly call: (
		method: string,
		params: unknown,
		options: {
			readonly requestId?: string;
			readonly mutation: boolean;
			readonly signal?: AbortSignal;
		},
	) => Effect.Effect<unknown, TransportError>;
	readonly ack: (sid: number, seq: number) => Effect.Effect<void>;
	readonly close: () => Effect.Effect<void>;
}

export interface SspSubscriptionRecord<S = unknown> {
	readonly sid: number;
	readonly topic: string;
	readonly sparse: boolean;
	readonly snapshotRef: SubscriptionRef.SubscriptionRef<S>;
	readonly foldRef: SynchronizedRef.SynchronizedRef<S>;
	readonly unsubscribe: () => Effect.Effect<void>;
}

interface LosslessChannelMessage<T> {
	readonly seq: number;
	readonly bytes: number;
	readonly payload: T;
}

interface LosslessChannel<T> {
	readonly offer: (payload: T, byteSize: number) => Effect.Effect<boolean>;
	readonly take: () => Effect.Effect<LosslessChannelMessage<T>>;
	readonly pendingBytes: () => Effect.Effect<number>;
	readonly overflowed: () => Effect.Effect<boolean>;
	readonly resetAfterCatchup: () => Effect.Effect<void>;
}

export function createLosslessChannel<T>(
	maxBufferedBytes: number = sspFlowLimits.maxBufferedBytes,
): Effect.Effect<LosslessChannel<T>> {
	return Effect.gen(function* () {
		const queue = yield* Queue.unbounded<LosslessChannelMessage<T>>();
		const bytesRef = yield* Ref.make(0);
		const seqRef = yield* Ref.make(0);
		const overflowRef = yield* Ref.make(false);

		return {
			offer: (payload, byteSize) =>
				Effect.gen(function* () {
					const currentBytes = yield* Ref.get(bytesRef);
					// invariant(ADR-E09): bounded per-peer byte cap with explicit overflow signal for catch-up
					if (currentBytes + byteSize > maxBufferedBytes) {
						yield* Ref.set(overflowRef, true);
						return false;
					}
					const seq = yield* Ref.updateAndGet(seqRef, (n) => n + 1);
					yield* Ref.update(bytesRef, (b) => b + byteSize);
					yield* Queue.offer(queue, { seq, bytes: byteSize, payload });
					return true;
				}),
			take: () =>
				Effect.gen(function* () {
					const item = yield* Queue.take(queue);
					yield* Ref.update(bytesRef, (b) => Math.max(0, b - item.bytes));
					return item;
				}),
			pendingBytes: () => Ref.get(bytesRef),
			overflowed: () => Ref.get(overflowRef),
			resetAfterCatchup: () =>
				Effect.gen(function* () {
					yield* Queue.clear(queue);
					yield* Ref.set(bytesRef, 0);
					yield* Ref.set(overflowRef, false);
				}),
		};
	});
}

interface InternalSub {
	sid: number;
	readonly topic: string;
	readonly sparse: boolean;
	cursor: string | null;
	lastSeq: number;
	readonly fold: (prev: unknown, frame: SspSubFrame) => unknown;
	readonly foldRef: SynchronizedRef.SynchronizedRef<unknown>;
	readonly snapshotRef: SubscriptionRef.SubscriptionRef<unknown>;
	readonly onStale?: () => void;
	readonly sink?: (frame: SspSubFrame) => Effect.Effect<void>;
}

interface CandidateStage {
	readonly candidate: SspWireAdapter;
	readonly features: ReadonlySet<string>;
	readonly maxCalls: number;
	readonly expectedSids: Set<number>;
	readonly readySids: Set<number>;
	readonly staged: Map<number, SspSubFrame[]>;
	readonly resumeDone: Deferred.Deferred<void, SspCutoverError>;
}

interface InFlightRead {
	readonly promise: Deferred.Deferred<unknown, TransportError>;
	readonly controller: AbortController;
	readers: number;
}

export interface SspSessionPoolService {
	readonly activeAdapterId: () => Effect.Effect<string | null>;
	readonly negotiatedFeatures: () => Effect.Effect<ReadonlySet<string>>;
	readonly supportsFreshHead: () => Effect.Effect<boolean>;
	readonly attachInitial: (adapter: SspWireAdapter) => Effect.Effect<void, TransportError>;
	readonly beginCutover: (candidate: SspWireAdapter) => Effect.Effect<
		{
			readonly deliverCandidateFrame: (frame: SspSubFrame) => Effect.Effect<void, SspCutoverError>;
			readonly failCandidate: (reason: string) => Effect.Effect<void>;
			readonly awaitCutover: () => Effect.Effect<void, SspCutoverError>;
		},
		TransportError | SspCutoverError
	>;
	readonly deliverActiveFrame: (frame: SspSubFrame) => Effect.Effect<void, SspCutoverError>;
	readonly subscribe: <S>(options: {
		readonly topic: string;
		readonly initial: S;
		readonly sparse?: boolean;
		readonly cursor?: string | null;
		readonly fold: (prev: S, frame: SspSubFrame) => S;
		readonly onStale?: () => void;
		readonly sink?: (frame: SspSubFrame) => Effect.Effect<void>;
	}) => Effect.Effect<SspSubscriptionRecord<S>, TransportError>;
	readonly read: <T = unknown>(
		method: string,
		params: unknown,
		options?: {
			readonly signal?: AbortSignal;
			readonly deadlineMs?: number;
			readonly deduplicate?: boolean;
		},
	) => Effect.Effect<T, TransportError>;
	readonly mutate: <T = unknown>(
		method: string,
		params: unknown,
		requestId: string,
	) => Effect.Effect<T, TransportError>;
	readonly receiptChannel: LosslessChannel<unknown>;
	readonly ptyChannel: LosslessChannel<Uint8Array>;
	readonly answerChannel: LosslessChannel<unknown>;
	readonly blobPartChannel: LosslessChannel<Uint8Array>;
}

export function createSspSessionPool(
	clientHelloBytes: string = canonicalJson({ major: 1, minor: 2 }),
): Effect.Effect<SspSessionPoolService> {
	return Effect.gen(function* () {
		interface CallLimiter {
			readonly setLimit: (nextLimit: number) => void;
			readonly tryAcquire: () => boolean;
			readonly release: () => void;
			readonly withSlot: <A, E>(eff: Effect.Effect<A, E>) => Effect.Effect<A, E>;
		}
		const makeCallLimiter = (initialLimit: number): CallLimiter => {
			let limit = Math.max(1, Math.floor(initialLimit));
			let inFlight = 0;
			const waiters: Deferred.Deferred<void>[] = [];
			const wakeWaiters = (): void => {
				while (inFlight < limit && waiters.length > 0) {
					const next = waiters.shift();
					if (next) {
						const woken = Deferred.doneUnsafe(next, Exit.void);
						if (woken) {
							inFlight += 1;
						}
					}
				}
			};
			const release = (): void => {
				inFlight = Math.max(0, inFlight - 1);
				wakeWaiters();
			};
			const setLimit = (nextLimit: number): void => {
				limit = Math.max(1, Math.floor(nextLimit));
				wakeWaiters();
			};
			const tryAcquire = (): boolean => {
				if (inFlight < limit) {
					inFlight += 1;
					return true;
				}
				return false;
			};
			return {
				setLimit,
				tryAcquire,
				release,
				withSlot: <A, E>(eff: Effect.Effect<A, E>): Effect.Effect<A, E> =>
					Effect.uninterruptibleMask((restore) =>
						Effect.gen(function* () {
							if (!tryAcquire()) {
								const gate = yield* Deferred.make<void>();
								waiters.push(gate);
								const waitExit = yield* Effect.exit(restore(Deferred.await(gate)));
								if (Exit.isFailure(waitExit)) {
									const idx = waiters.indexOf(gate);
									if (idx >= 0) {
										waiters.splice(idx, 1);
									} else if (Deferred.isDoneUnsafe(gate)) {
										release();
									}
									return yield* Effect.failCause(waitExit.cause);
								}
							}
							return yield* Effect.ensuring(restore(eff), Effect.sync(release));
						}),
					),
			};
		};

		const cloneForStagedFold = (value: unknown, seen = new WeakMap<object, unknown>()): unknown => {
			if (value === null || typeof value !== "object") return value;
			const cached = seen.get(value);
			if (cached !== undefined) return cached;
			if (value instanceof Uint8Array) {
				const copy = new Uint8Array(value.byteLength);
				copy.set(value);
				seen.set(value, copy);
				return copy;
			}
			if (ArrayBuffer.isView(value)) {
				const bytes = new Uint8Array(value.byteLength);
				bytes.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
				const Ctor = value.constructor as new (
					buffer: ArrayBuffer,
					byteOffset?: number,
					length?: number,
				) => ArrayBufferView;
				const copy =
					value instanceof DataView
						? new DataView(bytes.buffer)
						: new Ctor(
								bytes.buffer,
								0,
								value.byteLength /
									((value as { readonly BYTES_PER_ELEMENT?: number }).BYTES_PER_ELEMENT ?? 1),
							);
				seen.set(value, copy);
				return copy;
			}
			if (
				value instanceof ArrayBuffer ||
				(typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)
			) {
				const copy = new ArrayBuffer(value.byteLength);
				new Uint8Array(copy).set(new Uint8Array(value));
				seen.set(value, copy);
				return copy;
			}
			if (value instanceof Date) return new Date(value.getTime());
			if (value instanceof Map) {
				const copy = new Map<unknown, unknown>();
				seen.set(value, copy);
				for (const [k, v] of value.entries()) {
					copy.set(cloneForStagedFold(k, seen), cloneForStagedFold(v, seen));
				}
				return copy;
			}
			if (value instanceof Set) {
				const copy = new Set<unknown>();
				seen.set(value, copy);
				for (const item of value.values()) {
					copy.add(cloneForStagedFold(item, seen));
				}
				return copy;
			}
			if (Array.isArray(value)) {
				const copy: unknown[] = [];
				seen.set(value, copy);
				for (const item of value) copy.push(cloneForStagedFold(item, seen));
				return copy;
			}
			const copy: Record<string, unknown> = {};
			seen.set(value, copy);
			for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
				copy[k] = cloneForStagedFold(v, seen);
			}
			return copy;
		};

		const activeRef = yield* Ref.make<SspWireAdapter | null>(null);
		const featuresRef = yield* Ref.make<ReadonlySet<string>>(new Set());
		const maxCallsRef = yield* Ref.make<number>(sspSessionDefaults.calls);
		const callLimiter = makeCallLimiter(Math.max(1, sspSessionDefaults.calls));
		const nextSidRef = yield* Ref.make(1);
		const subsRef = yield* Ref.make<Map<number, InternalSub>>(new Map());
		const stageRef = yield* Ref.make<CandidateStage | null>(null);
		const pausedActiveFramesRef = yield* Ref.make<SspSubFrame[]>([]);
		const inFlightReadsRef = yield* Ref.make<Map<string, InFlightRead>>(new Map());

		const receiptChannel = yield* createLosslessChannel<unknown>();
		const ptyChannel = yield* createLosslessChannel<Uint8Array>();
		const answerChannel = yield* createLosslessChannel<unknown>();
		const blobPartChannel = yield* createLosslessChannel<Uint8Array>();

		const applyFrameToSub = (
			adapter: SspWireAdapter,
			sub: InternalSub,
			frame: SspSubFrame,
		): Effect.Effect<void, SspCutoverError> =>
			Effect.gen(function* () {
				if (frame.kind === "UPDATE" && frame.seq <= sub.lastSeq) {
					yield* adapter.ack(sub.sid, frame.seq);
					return;
				}
				if (frame.kind === "UPDATE" && sub.lastSeq > 0 && frame.seq > sub.lastSeq + 1) {
					const freshSid = yield* Ref.getAndUpdate(nextSidRef, (n) => n + 1);
					yield* Ref.update(subsRef, (map) => {
						const next = new Map(map);
						next.delete(sub.sid);
						sub.sid = freshSid;
						sub.lastSeq = 0;
						sub.cursor = null;
						next.set(freshSid, sub);
						return next;
					});
					yield* adapter.subscribe(freshSid, sub.topic, null, sub.sparse).pipe(
						Effect.mapError(
							(e) =>
								new SspCutoverError({
									code: "sequence_gap",
									message: e.message,
									sid: frame.sid,
								}),
						),
					);
					return;
				}
				if (frame.kind === "SNAP" && frame.stale && sub.onStale) {
					const onStale = sub.onStale;
					yield* Effect.try({
						try: () => onStale(),
						catch: (cause) =>
							new SspCutoverError({
								code: "sink_error",
								message: cause instanceof Error ? cause.message : String(cause),
								sid: frame.sid,
							}),
					});
				}
				// invariant(BP05-2.1/H6): fold ordered SSP deltas inside SynchronizedRef before publishing replaceable snapshot
				const nextSnapshot = yield* SynchronizedRef.updateAndGetEffect(sub.foldRef, (prev) =>
					Effect.try({
						try: () => sub.fold(prev, frame),
						catch: (cause) =>
							new SspCutoverError({
								code: "sink_error",
								message: cause instanceof Error ? cause.message : String(cause),
								sid: frame.sid,
							}),
					}),
				);
				sub.lastSeq = frame.seq;
				if (frame.kind !== "END" && frame.kind !== "CONTINUED" && frame.cursor !== undefined)
					sub.cursor = frame.cursor;
				yield* SubscriptionRef.set(sub.snapshotRef, nextSnapshot);
				if (sub.sink) yield* sub.sink(frame);
				if (frame.kind === "UPDATE") yield* adapter.ack(sub.sid, frame.seq);
			});

		const abortCutover = (stage: CandidateStage, error: SspCutoverError): Effect.Effect<void> =>
			Effect.gen(function* () {
				const currentStage = yield* Ref.get(stageRef);
				if (currentStage !== stage) return;
				yield* Ref.set(stageRef, null);
				yield* stage.candidate.close().pipe(Effect.ignore);
				const active = yield* Ref.get(activeRef);
				const paused = yield* Ref.getAndSet(pausedActiveFramesRef, []);
				if (active) {
					const subs = yield* Ref.get(subsRef);
					for (const frame of paused) {
						const sub = subs.get(frame.sid);
						if (sub) {
							yield* applyFrameToSub(active, sub, frame).pipe(Effect.ignore);
						}
					}
				}
				yield* Deferred.fail(stage.resumeDone, error).pipe(Effect.ignore);
			});

		const commitCutoverIfReady = (stage: CandidateStage): Effect.Effect<void, SspCutoverError> =>
			Effect.gen(function* () {
				for (const sid of stage.expectedSids) {
					if (!stage.readySids.has(sid)) return;
				}
				const subs = yield* Ref.get(subsRef);
				interface StagedSubCommit {
					readonly sub: InternalSub;
					readonly nextState: unknown;
					readonly lastSeq: number;
					readonly ackSeqs: readonly number[];
					readonly sawStale: boolean;
					readonly applied: readonly SspSubFrame[];
				}
				// invariant(BP05-2.1): fold all staged candidate frames into isolated cloned state and run onStale BEFORE swapping active route or clearing rollback state
				const preparedExit = yield* Effect.exit(
					Effect.gen(function* () {
						const commits: StagedSubCommit[] = [];
						for (const sub of subs.values()) {
							let simState = cloneForStagedFold(yield* SynchronizedRef.get(sub.foldRef));
							let simLastSeq = 0;
							const ackSeqs: number[] = [];
							const applied: SspSubFrame[] = [];
							let sawStale = false;
							const frames = stage.staged.get(sub.sid) ?? [];
							for (const frame of frames) {
								if (frame.kind === "UPDATE" && frame.seq <= simLastSeq) {
									ackSeqs.push(frame.seq);
									continue;
								}
								if (frame.kind === "UPDATE" && simLastSeq > 0 && frame.seq > simLastSeq + 1) {
									return yield* Effect.fail(
										new SspCutoverError({
											code: "sequence_gap",
											message: `Staged sequence gap on sid ${frame.sid}: expected ${simLastSeq + 1}, got ${frame.seq}`,
											sid: frame.sid,
										}),
									);
								}
								if (frame.kind === "SNAP" && frame.stale) {
									sawStale = true;
								}
								simState = yield* Effect.try({
									try: () => sub.fold(simState, frame),
									catch: (cause) =>
										new SspCutoverError({
											code: "sink_error",
											message: cause instanceof Error ? cause.message : String(cause),
											sid: frame.sid,
										}),
								});
								simLastSeq = frame.seq;
								if (frame.kind === "UPDATE") ackSeqs.push(frame.seq);
								applied.push(frame);
							}
							commits.push({
								sub,
								nextState: simState,
								lastSeq: simLastSeq,
								ackSeqs,
								sawStale,
								applied,
							});
						}
						for (const item of commits) {
							if (item.sawStale && item.sub.onStale) {
								const onStale = item.sub.onStale;
								yield* Effect.try({
									try: () => onStale(),
									catch: (cause) =>
										new SspCutoverError({
											code: "sink_error",
											message: cause instanceof Error ? cause.message : String(cause),
											sid: item.sub.sid,
										}),
								});
							}
						}
						return commits;
					}),
				);
				if (Exit.isFailure(preparedExit)) {
					const err =
						Option.getOrUndefined(Exit.findErrorOption(preparedExit)) ??
						new SspCutoverError({
							code: "sink_error",
							message: "Candidate staged fold failed",
						});
					yield* abortCutover(stage, err);
					return yield* Effect.fail(err);
				}

				const commits = preparedExit.value;
				const previous = yield* Ref.getAndSet(activeRef, stage.candidate);
				yield* Ref.set(featuresRef, stage.features);
				const nextLimit = Math.max(1, Math.floor(stage.maxCalls));
				yield* Ref.set(maxCallsRef, nextLimit);
				callLimiter.setLimit(nextLimit);
				yield* Ref.set(stageRef, null);
				yield* Ref.set(pausedActiveFramesRef, []);

				for (const item of commits) {
					yield* SynchronizedRef.set(item.sub.foldRef, item.nextState);
					item.sub.lastSeq = item.lastSeq;
					for (const frame of item.applied)
						if (frame.kind !== "END" && frame.kind !== "CONTINUED" && frame.cursor !== undefined)
							item.sub.cursor = frame.cursor;
					yield* SubscriptionRef.set(item.sub.snapshotRef, item.nextState);
					if (item.sub.sink) for (const frame of item.applied) yield* item.sub.sink(frame);
					for (const seq of item.ackSeqs) {
						yield* stage.candidate.ack(item.sub.sid, seq).pipe(Effect.ignore);
					}
				}
				if (previous) {
					yield* previous.close().pipe(Effect.ignore);
				}
				yield* Deferred.succeed(stage.resumeDone, undefined);
			});

		const service: SspSessionPoolService = {
			activeAdapterId: () => Ref.get(activeRef).pipe(Effect.map((a) => a?.id ?? null)),
			negotiatedFeatures: () => Ref.get(featuresRef),
			supportsFreshHead: () =>
				Ref.get(featuresRef).pipe(Effect.map((f) => f.has(SSP_FEATURE_CONVERSATION_FRESH_HEAD))),
			attachInitial: (adapter) =>
				Effect.gen(function* () {
					const offered = clientFeaturesForCarrier(adapter.carrier);
					const negotiated = yield* adapter.hello(clientHelloBytes, offered);
					const intersected = intersectFeatures(offered, negotiated.features);
					const limit = Math.max(1, Math.floor(negotiated.maxCalls));
					yield* Ref.set(activeRef, adapter);
					yield* Ref.set(featuresRef, intersected);
					yield* Ref.set(maxCallsRef, limit);
					callLimiter.setLimit(limit);
				}),
			beginCutover: (candidate) =>
				Effect.gen(function* () {
					const offered = clientFeaturesForCarrier(candidate.carrier);
					const negotiated = yield* candidate.hello(clientHelloBytes, offered);
					const intersected = intersectFeatures(offered, negotiated.features);
					const subs = yield* Ref.get(subsRef);
					const expectedSids = new Set<number>(subs.keys());
					const resumeDone = yield* Deferred.make<void, SspCutoverError>();
					const stage: CandidateStage = {
						candidate,
						features: intersected,
						maxCalls: negotiated.maxCalls,
						expectedSids,
						readySids: new Set(),
						staged: new Map(),
						resumeDone,
					};
					yield* Ref.set(stageRef, stage);

					for (const sub of subs.values()) {
						const useSparse = sub.sparse && intersected.has(SSP_FEATURE_CONVERSATION_FRESH_HEAD);
						const subExit = yield* Effect.exit(
							candidate.subscribe(sub.sid, sub.topic, sub.cursor, useSparse),
						);
						if (Exit.isFailure(subExit)) {
							const err = new SspCutoverError({
								code: "candidate_failed",
								message: "Candidate failed to reissue subscription",
								sid: sub.sid,
							});
							yield* abortCutover(stage, err);
							return yield* Effect.fail(err);
						}
					}
					if (expectedSids.size === 0) {
						yield* commitCutoverIfReady(stage);
					}
					return {
						deliverCandidateFrame: (frame: SspSubFrame) =>
							Effect.gen(function* () {
								const cur = yield* Ref.get(stageRef);
								if (cur !== stage) return;
								if (frame.kind === "UPDATE" && !stage.readySids.has(frame.sid)) {
									const err = new SspCutoverError({
										code: "update_before_resume",
										message: `Received UPDATE on sid ${frame.sid} before SNAP/END/CONTINUED`,
										sid: frame.sid,
									});
									yield* abortCutover(stage, err);
									return yield* Effect.fail(err);
								}
								const list = stage.staged.get(frame.sid) ?? [];
								list.push(frame);
								stage.staged.set(frame.sid, list);
								if (frame.kind === "SNAP" || frame.kind === "END" || frame.kind === "CONTINUED") {
									stage.readySids.add(frame.sid);
									yield* commitCutoverIfReady(stage);
								}
							}),
						failCandidate: (reason: string) =>
							abortCutover(
								stage,
								new SspCutoverError({ code: "candidate_failed", message: reason }),
							),
						awaitCutover: () => Deferred.await(stage.resumeDone),
					};
				}),
			deliverActiveFrame: (frame) =>
				Effect.gen(function* () {
					const stage = yield* Ref.get(stageRef);
					if (stage !== null) {
						yield* Ref.update(pausedActiveFramesRef, (list) => [...list, frame]);
						return;
					}
					const active = yield* Ref.get(activeRef);
					if (!active) return;
					const sub = (yield* Ref.get(subsRef)).get(frame.sid);
					if (!sub) return;
					yield* applyFrameToSub(active, sub, frame);
				}),
			subscribe: <S>(options: {
				readonly topic: string;
				readonly initial: S;
				readonly sparse?: boolean;
				readonly cursor?: string | null;
				readonly fold: (prev: S, frame: SspSubFrame) => S;
				readonly onStale?: () => void;
				readonly sink?: (frame: SspSubFrame) => Effect.Effect<void>;
			}) =>
				Effect.gen(function* () {
					const active = yield* Ref.get(activeRef);
					if (!active) {
						return yield* Effect.fail(
							new TransportError({
								code: "no_active_session",
								message: "No active SSP session attached",
								retryable: true,
							}),
						);
					}
					const features = yield* Ref.get(featuresRef);
					const sid = yield* Ref.getAndUpdate(nextSidRef, (n) => n + 1);
					const foldRef = yield* SynchronizedRef.make<S>(options.initial);
					const snapshotRef = yield* SubscriptionRef.make<S>(options.initial);
					const sparse =
						Boolean(options.sparse) && features.has(SSP_FEATURE_CONVERSATION_FRESH_HEAD);
					const internal: InternalSub = {
						sid,
						topic: options.topic,
						sparse,
						cursor: options.cursor ?? null,
						lastSeq: 0,
						fold: options.fold as (prev: unknown, frame: SspSubFrame) => unknown,
						foldRef: foldRef as SynchronizedRef.SynchronizedRef<unknown>,
						snapshotRef: snapshotRef as SubscriptionRef.SubscriptionRef<unknown>,
						...(options.onStale !== undefined ? { onStale: options.onStale } : {}),
						...(options.sink !== undefined ? { sink: options.sink } : {}),
					};
					yield* Ref.update(subsRef, (m) => {
						const next = new Map(m);
						next.set(sid, internal);
						return next;
					});
					yield* active.subscribe(sid, options.topic, internal.cursor, sparse).pipe(
						Effect.tapError(() =>
							Ref.update(subsRef, (m) => {
								const next = new Map(m);
								next.delete(internal.sid);
								return next;
							}),
						),
					);
					const stage = yield* Ref.get(stageRef);
					if (stage) {
						stage.expectedSids.add(sid);
						const stageSparse =
							Boolean(options.sparse) && stage.features.has(SSP_FEATURE_CONVERSATION_FRESH_HEAD);
						yield* stage.candidate.subscribe(sid, options.topic, internal.cursor, stageSparse);
					}
					return {
						sid,
						topic: options.topic,
						sparse,
						snapshotRef,
						foldRef,
						unsubscribe: () =>
							Effect.gen(function* () {
								yield* Ref.update(subsRef, (m) => {
									const next = new Map(m);
									next.delete(internal.sid);
									return next;
								});
								const curActive = yield* Ref.get(activeRef);
								if (curActive) {
									yield* curActive.unsubscribe(internal.sid).pipe(Effect.ignore);
								}
								const curStage = yield* Ref.get(stageRef);
								if (curStage) {
									curStage.expectedSids.delete(internal.sid);
									curStage.readySids.delete(internal.sid);
									yield* curStage.candidate.unsubscribe(internal.sid).pipe(Effect.ignore);
									yield* commitCutoverIfReady(curStage).pipe(Effect.ignore);
								}
							}),
					};
				}),
			read: <T = unknown>(
				method: string,
				params: unknown,
				options?: {
					readonly signal?: AbortSignal;
					readonly deadlineMs?: number;
					readonly deduplicate?: boolean;
				},
			) =>
				Effect.gen(function* () {
					const abortErrorFor = (sig: AbortSignal): TransportError => {
						const reason = sig.reason;
						if (reason instanceof TransportError) return reason;
						const msg =
							reason instanceof Error
								? reason.message
								: reason !== undefined
									? String(reason)
									: `Read ${method} aborted`;
						return new TransportError({
							code: "aborted",
							message: msg,
							retryable: false,
						});
					};
					if (options?.signal?.aborted) {
						return yield* Effect.fail(abortErrorFor(options.signal));
					}
					const initialActive = yield* Ref.get(activeRef);
					if (!initialActive) {
						return yield* Effect.fail(
							new TransportError({
								code: "no_active_session",
								message: "No active SSP session attached",
								retryable: true,
							}),
						);
					}
					const dedup = options?.deduplicate ?? true;
					const key = `${initialActive.id}:${method}:${canonicalJson(params ?? null)}`;
					if (!dedup) {
						const controller = new AbortController();
						const callerAbort = yield* Deferred.make<never, TransportError>();
						const onAbort = () => {
							controller.abort(options?.signal?.reason);
							if (options?.signal) {
								Effect.runFork(Deferred.fail(callerAbort, abortErrorFor(options.signal)));
							}
						};
						options?.signal?.addEventListener("abort", onAbort, { once: true });
						const runCall = callLimiter.withSlot(
							Effect.gen(function* () {
								if (controller.signal.aborted && options?.signal) {
									return yield* Effect.fail(abortErrorFor(options.signal));
								}
								const liveActive = yield* Ref.get(activeRef);
								if (!liveActive) {
									return yield* Effect.fail(
										new TransportError({
											code: "no_active_session",
											message: "No active SSP session attached",
											retryable: true,
										}),
									);
								}
								return yield* liveActive.call(method, params, {
									mutation: false,
									signal: controller.signal,
								});
							}),
						);
						const raced = options?.signal
							? Effect.raceFirst(runCall, Deferred.await(callerAbort))
							: runCall;
						const res = yield* Effect.ensuring(
							raced.pipe(Effect.timeoutOption(Duration.millis(options?.deadlineMs ?? 30_000))),
							Effect.sync(() => options?.signal?.removeEventListener("abort", onAbort)),
						);
						if (Option.isNone(res)) {
							controller.abort(new Error("read deadline"));
							return yield* Effect.fail(
								new TransportError({
									code: "read_timeout",
									message: `Read ${method} timed out`,
									retryable: true,
								}),
							);
						}
						return res.value as T;
					}

					const existing = (yield* Ref.get(inFlightReadsRef)).get(key);
					let entry: InFlightRead;
					let isOwner = false;
					if (existing) {
						existing.readers += 1;
						entry = existing;
					} else {
						const deferred = yield* Deferred.make<unknown, TransportError>();
						const controller = new AbortController();
						entry = { promise: deferred, controller, readers: 1 };
						isOwner = true;
						yield* Ref.update(inFlightReadsRef, (m) => {
							const next = new Map(m);
							next.set(key, entry);
							return next;
						});
					}

					const releaseReader = Effect.gen(function* () {
						entry.readers -= 1;
						if (entry.readers <= 0) {
							entry.controller.abort(new Error("all readers departed"));
							yield* Ref.update(inFlightReadsRef, (m) => {
								if (m.get(key) !== entry) return m;
								const next = new Map(m);
								next.delete(key);
								return next;
							});
						}
					});

					if (isOwner) {
						const acquiredNow = callLimiter.tryAcquire();
						let wireEffect: Effect.Effect<unknown, TransportError>;
						if (acquiredNow) {
							const liveActive = yield* Ref.get(activeRef);
							if (!liveActive) {
								callLimiter.release();
								wireEffect = Effect.fail(
									new TransportError({
										code: "no_active_session",
										message: "No active SSP session attached",
										retryable: true,
									}),
								);
							} else {
								wireEffect = Effect.ensuring(
									liveActive.call(method, params, {
										mutation: false,
										signal: entry.controller.signal,
									}),
									Effect.sync(callLimiter.release),
								);
							}
						} else {
							wireEffect = callLimiter.withSlot(
								Effect.gen(function* () {
									if (entry.controller.signal.aborted) {
										return yield* Effect.fail(
											new TransportError({
												code: "aborted",
												message: `Read ${method} aborted`,
												retryable: false,
											}),
										);
									}
									const liveActive = yield* Ref.get(activeRef);
									if (!liveActive) {
										return yield* Effect.fail(
											new TransportError({
												code: "no_active_session",
												message: "No active SSP session attached",
												retryable: true,
											}),
										);
									}
									return yield* liveActive.call(method, params, {
										mutation: false,
										signal: entry.controller.signal,
									});
								}),
							);
						}
						yield* Effect.forkDetach(
							wireEffect.pipe(
								Effect.timeoutOption(Duration.millis(options?.deadlineMs ?? 30_000)),
								Effect.flatMap((opt) =>
									Option.isSome(opt)
										? Deferred.succeed(entry.promise, opt.value)
										: Deferred.fail(
												entry.promise,
												new TransportError({
													code: "read_timeout",
													message: `Read ${method} timed out`,
													retryable: true,
												}),
											),
								),
								Effect.catch((err) => Deferred.fail(entry.promise, err)),
								Effect.ensuring(
									Ref.update(inFlightReadsRef, (m) => {
										if (m.get(key) !== entry) return m;
										const next = new Map(m);
										next.delete(key);
										return next;
									}),
								),
							),
						);
					}

					if (options?.signal) {
						const sig = options.signal;
						const callerAbort = yield* Deferred.make<never, TransportError>();
						const onAbort = () => {
							Effect.runFork(Deferred.fail(callerAbort, abortErrorFor(sig)));
						};
						sig.addEventListener("abort", onAbort, { once: true });
						const result = yield* Effect.ensuring(
							Effect.raceFirst(Deferred.await(entry.promise), Deferred.await(callerAbort)),
							Effect.sync(() => sig.removeEventListener("abort", onAbort)).pipe(
								Effect.andThen(releaseReader),
							),
						);
						return result as T;
					}

					const result = yield* Effect.ensuring(Deferred.await(entry.promise), releaseReader);
					return result as T;
				}),
			mutate: <T = unknown>(method: string, params: unknown, requestId: string) =>
				Effect.gen(function* () {
					// invariant(BP05-2.1): acquire call slot before reading activeRef so queued mutations follow cutover; zero wire cancellation and immutable requestId
					const result = yield* Effect.uninterruptible(
						callLimiter.withSlot(
							Effect.gen(function* () {
								const liveActive = yield* Ref.get(activeRef);
								if (!liveActive) {
									return yield* Effect.fail(
										new TransportError({
											code: "no_active_session",
											message: "No active SSP session attached",
											retryable: true,
										}),
									);
								}
								return yield* liveActive.call(method, params, { requestId, mutation: true });
							}),
						),
					);
					return result as T;
				}),
			receiptChannel,
			ptyChannel,
			answerChannel,
			blobPartChannel,
		};
		return service;
	});
}

import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { SimulatorIsolationMode } from "@hudson/protocol/bp/simulator";
import { atomicPublishSync, ensurePrivateDirectorySync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { type BrokerFault, brokerPreEffectFault } from "../errors.ts";

const DETACH_SHUTDOWN_DELAY_MS = 10 * 60_000;

const ConsentFileSchema = Schema.Struct({
	agentToolsEnabled: Schema.Boolean,
	allowedDevices: Schema.Array(Schema.String),
	isolationMode: Schema.Literals(["isolated", "shared"]),
	sharedDevices: Schema.Array(Schema.String),
});

type SimulatorConsentState = typeof ConsentFileSchema.Type;

const DEFAULT_CONSENT: SimulatorConsentState = {
	agentToolsEnabled: true,
	allowedDevices: [],
	isolationMode: "isolated",
	sharedDevices: [],
};

const CORRUPTED_FAIL_CLOSED_CONSENT: SimulatorConsentState = {
	agentToolsEnabled: false,
	allowedDevices: [],
	isolationMode: "isolated",
	sharedDevices: [],
};

interface OwnedDeviceEntry {
	readonly udid: string;
	readonly bootInstance: string;
	readonly ownerThreadId?: string;
	readonly detachedAtMs?: number;
}

interface ThreadLeaseEntry {
	readonly udid: string;
	readonly ownerThreadId: string;
	readonly kind: "owned" | "borrowed" | "takeover";
	readonly acquiredAtMs: number;
	readonly busy: boolean;
}

const OwnedFileSchema = Schema.Struct({
	devices: Schema.Record(
		Schema.String,
		Schema.Struct({
			udid: Schema.String,
			bootInstance: Schema.String,
			ownerThreadId: Schema.optionalKey(Schema.String),
			detachedAtMs: Schema.optionalKey(Schema.Number),
		}),
	),
	leases: Schema.Record(
		Schema.String,
		Schema.Struct({
			udid: Schema.String,
			ownerThreadId: Schema.String,
			kind: Schema.Literals(["owned", "borrowed", "takeover"]),
			acquiredAtMs: Schema.Number,
			busy: Schema.Boolean,
		}),
	),
});

type OwnedState = {
	readonly devices: Record<string, OwnedDeviceEntry>;
	readonly leases: Record<string, ThreadLeaseEntry>;
};

type ConsentEvent =
	| { readonly kind: "revoked"; readonly udid: string }
	| { readonly kind: "agent_tools_disabled" }
	| { readonly kind: "allowed"; readonly udid: string };

export interface SimulatorConsentManager {
	readonly getConsent: () => Effect.Effect<SimulatorConsentState>;
	readonly setConsent: (patch: {
		readonly udid?: string;
		readonly allow?: boolean;
		readonly agentToolsEnabled?: boolean;
		readonly isolationMode?: SimulatorIsolationMode;
		readonly shared?: boolean;
	}) => Effect.Effect<SimulatorConsentState, BrokerFault>;
	readonly requireConsented: (
		udid: string,
		action: string,
	) => Effect.Effect<SimulatorConsentState, BrokerFault>;
	readonly withConsentWatch: <A, E>(
		udid: string,
		effect: Effect.Effect<A, E>,
	) => Effect.Effect<A, E | BrokerFault>;
	readonly subscribeEvents: () => Stream.Stream<ConsentEvent>;
	readonly acquireLease: (input: {
		readonly udid: string;
		readonly threadId: string;
		readonly action: string;
		readonly ancestorThreadId?: string;
		readonly bootInstance?: string;
		readonly bootedByBroker?: boolean;
	}) => Effect.Effect<ThreadLeaseEntry, BrokerFault>;
	readonly releaseInflight: (udid: string, threadId: string) => Effect.Effect<void>;
	readonly releaseThreadLease: (udid: string, threadId?: string) => Effect.Effect<void>;
	readonly claimThreadLease: (
		udid: string,
		threadId: string,
	) => Effect.Effect<ThreadLeaseEntry, BrokerFault>;
	readonly getLease: (udid: string) => Effect.Effect<ThreadLeaseEntry | undefined>;
	readonly getOwnedDevice: (udid: string) => Effect.Effect<OwnedDeviceEntry | undefined>;
	readonly markDetached: (udid: string) => Effect.Effect<void>;
	readonly canAutoShutdown: (
		udid: string,
		bootInstance: string,
		activeStreamViewers: number,
	) => Effect.Effect<boolean>;
}

function writePrivateJson(path: string, value: unknown): void {
	ensurePrivateDirectorySync(join(path, ".."), { recursive: true });
	atomicPublishSync(path, new TextEncoder().encode(JSON.stringify(value, null, "\t")));
	chmodSync(path, 0o600);
}

function readConsentFile(path: string): SimulatorConsentState {
	if (!existsSync(path)) return DEFAULT_CONSENT;
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		const decoded = Schema.decodeUnknownOption(ConsentFileSchema)(parsed);
		if (decoded._tag === "None") return CORRUPTED_FAIL_CLOSED_CONSENT;
		return decoded.value;
	} catch {
		return CORRUPTED_FAIL_CLOSED_CONSENT;
	}
}

function readOwnedFile(path: string): OwnedState {
	if (!existsSync(path)) return { devices: {}, leases: {} };
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
		const decoded = Schema.decodeUnknownOption(OwnedFileSchema)(parsed);
		if (decoded._tag === "None") return { devices: {}, leases: {} };
		return decoded.value as OwnedState;
	} catch {
		return { devices: {}, leases: {} };
	}
}

export function makeSimulatorConsentManager(
	dataDir: string,
): Effect.Effect<SimulatorConsentManager, never, Scope.Scope> {
	return Effect.gen(function* () {
		const consentPath = join(dataDir, "simulator-consent.json");
		const ownedPath = join(dataDir, "simulator-owned.json");

		const consentRef = yield* Ref.make<SimulatorConsentState>(readConsentFile(consentPath));
		const ownedRef = yield* Ref.make<OwnedState>(readOwnedFile(ownedPath));
		const pubsub = yield* Effect.acquireRelease(PubSub.unbounded<ConsentEvent>(), (ps) =>
			PubSub.shutdown(ps),
		);
		const udidLocks = new Map<string, Semaphore.Semaphore>();
		const getLock = (udid: string) => {
			let lock = udidLocks.get(udid);
			if (!lock) {
				lock = Semaphore.makeUnsafe(1);
				udidLocks.set(udid, lock);
			}
			return lock;
		};

		const getConsent: SimulatorConsentManager["getConsent"] = () =>
			Effect.sync(() => readConsentFile(consentPath)).pipe(
				Effect.tap((latest) => Ref.set(consentRef, latest)),
			);

		const setConsent: SimulatorConsentManager["setConsent"] = (patch) => {
			const lockKey = patch.udid ?? "__global__";
			return getLock(lockKey).withPermits(1)(
				Effect.gen(function* () {
					const current = yield* getConsent();
					const allowedSet = new Set(current.allowedDevices);
					const sharedSet = new Set(current.sharedDevices);
					let revokedUdid: string | undefined;
					let allowedUdid: string | undefined;

					if (patch.udid !== undefined && patch.allow !== undefined) {
						if (patch.allow) {
							allowedSet.add(patch.udid);
							allowedUdid = patch.udid;
						} else {
							allowedSet.delete(patch.udid);
							revokedUdid = patch.udid;
						}
					}
					if (patch.udid !== undefined && patch.shared !== undefined) {
						if (patch.shared) sharedSet.add(patch.udid);
						else sharedSet.delete(patch.udid);
					}

					const next: SimulatorConsentState = {
						agentToolsEnabled: patch.agentToolsEnabled ?? current.agentToolsEnabled,
						allowedDevices: [...allowedSet].sort(),
						isolationMode: patch.isolationMode ?? current.isolationMode,
						sharedDevices: [...sharedSet].sort(),
					};
					writePrivateJson(consentPath, next);
					yield* Ref.set(consentRef, next);

					if (!next.agentToolsEnabled) {
						yield* PubSub.publish(pubsub, { kind: "agent_tools_disabled" });
					}
					if (revokedUdid !== undefined) {
						yield* PubSub.publish(pubsub, { kind: "revoked", udid: revokedUdid });
					}
					if (allowedUdid !== undefined) {
						yield* PubSub.publish(pubsub, { kind: "allowed", udid: allowedUdid });
					}
					return next;
				}),
			);
		};

		const requireConsented: SimulatorConsentManager["requireConsented"] = (udid, action) =>
			getLock(udid).withPermits(1)(
				Effect.gen(function* () {
					const state = yield* getConsent();
					if (!state.agentToolsEnabled) {
						return yield* Effect.fail(
							brokerPreEffectFault(
								"denied",
								{ reason: "simulator_agent_tools_disabled", udid, action },
								"Simulator agent tools are disabled by owner consent settings.",
							),
						);
					}
					if (!state.allowedDevices.includes(udid)) {
						return yield* Effect.fail(
							brokerPreEffectFault(
								"denied",
								{ reason: "simulator_consent_required", udid, action },
								`Simulator device ${udid} requires explicit owner consent before ${action}.`,
							),
						);
					}
					return state;
				}),
			);

		const withConsentWatch: SimulatorConsentManager["withConsentWatch"] = (udid, effect) =>
			Effect.scoped(
				Effect.gen(function* () {
					const revoked = yield* Deferred.make<never, BrokerFault>();
					const queue = yield* PubSub.subscribe(pubsub);
					yield* Effect.forkScoped(
						Effect.forever(
							Effect.gen(function* () {
								const ev = yield* PubSub.take(queue);
								if (
									ev.kind === "agent_tools_disabled" ||
									(ev.kind === "revoked" && ev.udid === udid)
								) {
									yield* Deferred.fail(
										revoked,
										brokerPreEffectFault(
											"denied",
											{ reason: "simulator_consent_revoked", udid },
											`Simulator consent for ${udid} was revoked mid-operation.`,
										),
									);
								}
							}),
						),
					);
					return yield* Effect.raceFirst(effect, Deferred.await(revoked));
				}),
			);

		const subscribeEvents: SimulatorConsentManager["subscribeEvents"] = () =>
			Stream.fromPubSub(pubsub);

		const persistOwned = (next: OwnedState) =>
			Effect.sync(() => {
				writePrivateJson(ownedPath, next);
			}).pipe(Effect.andThen(Ref.set(ownedRef, next)));

		const acquireLease: SimulatorConsentManager["acquireLease"] = (input) =>
			getLock(input.udid).withPermits(1)(
				Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					const consent = yield* getConsent();
					const owned = yield* Ref.get(ownedRef);
					const existingLease = owned.leases[input.udid];
					const isShared =
						consent.isolationMode === "shared" || consent.sharedDevices.includes(input.udid);

					let nextKind: ThreadLeaseEntry["kind"] = "owned";
					if (existingLease && existingLease.ownerThreadId !== input.threadId) {
						if (input.ancestorThreadId && input.ancestorThreadId === existingLease.ownerThreadId) {
							if (input.action === "shutdown") {
								return yield* Effect.fail(
									brokerPreEffectFault(
										"denied",
										{ reason: "borrowed_lease_cannot_shutdown", udid: input.udid },
										"Child/reviewer threads borrowing an ancestor simulator cannot shut it down.",
									),
								);
							}
							if (existingLease.busy) {
								return yield* Effect.fail(
									brokerPreEffectFault(
										"conflict",
										{ reason: "ancestor_simulator_busy", udid: input.udid },
										"Ancestor thread is actively using this simulator.",
									),
								);
							}
							nextKind = "borrowed";
						} else if (!isShared) {
							if (existingLease.busy) {
								return yield* Effect.fail(
									brokerPreEffectFault(
										"conflict",
										{
											reason: "device_busy_other_thread",
											udid: input.udid,
											ownerThreadId: existingLease.ownerThreadId,
										},
										`Simulator ${input.udid} is currently busy in thread ${existingLease.ownerThreadId}.`,
									),
								);
							}
							nextKind = "takeover";
						}
					}

					const nextLease: ThreadLeaseEntry = {
						udid: input.udid,
						ownerThreadId:
							nextKind === "borrowed" && existingLease
								? existingLease.ownerThreadId
								: input.threadId,
						kind: nextKind,
						acquiredAtMs: nowMs,
						busy: true,
					};

					const nextDevices = { ...owned.devices };
					if (input.bootedByBroker && input.bootInstance) {
						nextDevices[input.udid] = {
							udid: input.udid,
							bootInstance: input.bootInstance,
							ownerThreadId: nextLease.ownerThreadId,
						};
					}

					yield* persistOwned({
						devices: nextDevices,
						leases: {
							...owned.leases,
							[input.udid]: nextLease,
						},
					});
					return nextLease;
				}),
			);

		const releaseInflight: SimulatorConsentManager["releaseInflight"] = (udid, threadId) =>
			getLock(udid).withPermits(1)(
				Effect.gen(function* () {
					const owned = yield* Ref.get(ownedRef);
					const existing = owned.leases[udid];
					if (!existing) return;
					if (existing.ownerThreadId !== threadId && existing.kind !== "borrowed") return;
					yield* persistOwned({
						...owned,
						leases: {
							...owned.leases,
							[udid]: { ...existing, busy: false },
						},
					});
				}),
			);

		const releaseThreadLease: SimulatorConsentManager["releaseThreadLease"] = (udid, threadId) =>
			getLock(udid).withPermits(1)(
				Effect.gen(function* () {
					const owned = yield* Ref.get(ownedRef);
					const existing = owned.leases[udid];
					if (threadId && existing && existing.ownerThreadId !== threadId) {
						return;
					}
					const nextLeases = { ...owned.leases };
					delete nextLeases[udid];
					const dev = owned.devices[udid];
					const nextDevices = { ...owned.devices };
					if (dev) {
						const { ownerThreadId: _dropOwner, ...rest } = dev;
						nextDevices[udid] = rest;
					}
					yield* persistOwned({ devices: nextDevices, leases: nextLeases });
				}),
			);

		const claimThreadLease: SimulatorConsentManager["claimThreadLease"] = (udid, threadId) =>
			acquireLease({ udid, threadId, action: "claim" }).pipe(
				Effect.tap(() => releaseInflight(udid, threadId)),
			);

		const getLease: SimulatorConsentManager["getLease"] = (udid) =>
			Ref.get(ownedRef).pipe(Effect.map((s) => s.leases[udid]));

		const getOwnedDevice: SimulatorConsentManager["getOwnedDevice"] = (udid) =>
			Ref.get(ownedRef).pipe(Effect.map((s) => s.devices[udid]));

		const markDetached: SimulatorConsentManager["markDetached"] = (udid) =>
			getLock(udid).withPermits(1)(
				Effect.gen(function* () {
					const nowMs = yield* Clock.currentTimeMillis;
					const owned = yield* Ref.get(ownedRef);
					const dev = owned.devices[udid];
					if (!dev) return;
					yield* persistOwned({
						...owned,
						devices: {
							...owned.devices,
							[udid]: { ...dev, detachedAtMs: nowMs },
						},
					});
				}),
			);

		const canAutoShutdown: SimulatorConsentManager["canAutoShutdown"] = (
			udid,
			bootInstance,
			activeStreamViewers,
		) =>
			Effect.gen(function* () {
				if (activeStreamViewers > 0) return false;
				const owned = yield* Ref.get(ownedRef);
				const dev = owned.devices[udid];
				if (!dev || dev.bootInstance !== bootInstance) return false;
				const lease = owned.leases[udid];
				if (lease) return false;
				const nowMs = yield* Clock.currentTimeMillis;
				if (dev.detachedAtMs === undefined) return false;
				return nowMs - dev.detachedAtMs >= DETACH_SHUTDOWN_DELAY_MS;
			});

		return {
			getConsent,
			setConsent,
			requireConsented,
			withConsentWatch,
			subscribeEvents,
			acquireLease,
			releaseInflight,
			releaseThreadLease,
			claimThreadLease,
			getLease,
			getOwnedDevice,
			markDetached,
			canAutoShutdown,
		};
	});
}

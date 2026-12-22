import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CarrierFailure,
	type ChannelAdapterService,
	ChannelDrainService,
	channelProfile,
	makeChannelDrainService,
	makeChannelGateway,
} from "@hudson/channels";
import { acquireSqliteChannelStorage } from "@hudson/channels/local";
import { GovernorError, LIMIT_PROBE_CONFIRMATION_COUNT, makePlanGovernor } from "@hudson/inference";
import { toOwnedBytes } from "@hudson/protocol/crypto";
import type { InferenceProfileId } from "@hudson/protocol/ids";
import { bunSqliteToSqlExecutor, openSqliteDatabase } from "@hudson/store/sqlite";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const PROFILE_ID = Schema.decodeUnknownSync(
	Schema.String.pipe(Schema.check(Schema.isMinLength(1))),
)("prof_aaaaaaaaaaaaaaaaaaaaaaaaaa") as InferenceProfileId;

describe("End-to-end channel delivery & PlanGovernor recovery journey across SQLite restart", () => {
	test("ChannelDrainService recovers a throttled reply across SQLite close/reopen with exactly-once delivery", async () => {
		const dir = makeTempDir("hh-journey-ch-recovery-");
		const dbPath = join(dir, "channels.sqlite");
		const key = toOwnedBytes(new Uint8Array(32).fill(9));
		const sentKeys: string[] = [];
		let failFirstClose = true;

		const makeAdapter = (): ChannelAdapterService => ({
			platform: "slack",
			bindingId: "bind_slack_journey",
			generation: 1,
			profile: channelProfile("slack"),
			receive: () =>
				Effect.fail(new CarrierFailure({ code: "unsupported", message: "n/a", platform: "slack" })),
			perform: (op) => {
				if (op.kind === "open") {
					return Effect.succeed({ kind: "sent", ids: ["ts_journey_1"] });
				}
				if (failFirstClose) {
					failFirstClose = false;
					return Effect.fail(
						new CarrierFailure({
							code: "throttled",
							message: "rate limited on first attempt",
							platform: "slack",
							retryAfterMs: 5_000,
						}),
					);
				}
				sentKeys.push(`${op.kind}:${op.bindingId}`);
				return Effect.succeed({ kind: "sent", ids: ["ts_journey_1"] });
			},
			reconcile: () => Effect.succeed({ kind: "unknown" as const }),
		});

		const wakeAt = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(1_760_000_000_000);
					const storage = yield* acquireSqliteChannelStorage(dbPath);
					const gw = yield* makeChannelGateway(storage, {
						accountId: "acct_journey_1",
						ingressKey: key,
						inboundPublicKey: () =>
							Effect.succeed({ key: toOwnedBytes(new Uint8Array(32).fill(3)), epoch: 1 }),
						hostFor: () => Effect.succeed("host_journey_1"),
						managerNamed: () => Effect.succeed(null),
					});
					yield* gw.registerBinding(
						{
							bindingId: "bind_slack_journey",
							platform: "slack",
							runtime: "local",
							generation: 1,
							credentials: {},
						},
						() => Effect.succeed(makeAdapter()),
					);
					yield* gw.streams.accept({
						bindingId: "bind_slack_journey",
						frame: { t: "stream.open", outboundId: "out_journey_1", conversationId: "C900" },
						adapterFor: (id) => gw.adapters.get(id),
					});
					yield* gw.streams
						.accept({
							bindingId: "bind_slack_journey",
							frame: {
								t: "stream.close",
								outboundId: "out_journey_1",
								finalMarkdown: "Delivered after restart",
							},
							adapterFor: (id) => gw.adapters.get(id),
						})
						.pipe(Effect.ignore);
					const drainLayer = Layer.succeed(
						ChannelDrainService,
						makeChannelDrainService({
							storage,
							outbox: gw.outbox,
							streams: gw.streams,
							adapterFor: (id) => gw.adapters.get(id),
						}),
					);
					const firstDrain = yield* Effect.gen(function* () {
						const svc = yield* ChannelDrainService;
						return yield* svc.drain({ leaseOwner: "worker_before_crash" });
					}).pipe(Effect.provide(drainLayer));
					expect(sentKeys).toHaveLength(0);
					expect(firstDrain.nextWakeAt).not.toBeNull();
					return firstDrain.nextWakeAt as number;
				}),
			).pipe(Effect.provide(TestClock.layer())),
		);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(wakeAt + 1_000);
					const storage = yield* acquireSqliteChannelStorage(dbPath);
					const gw = yield* makeChannelGateway(storage, {
						accountId: "acct_journey_1",
						ingressKey: key,
						inboundPublicKey: () =>
							Effect.succeed({ key: toOwnedBytes(new Uint8Array(32).fill(3)), epoch: 1 }),
						hostFor: () => Effect.succeed("host_journey_1"),
						managerNamed: () => Effect.succeed(null),
					});
					yield* gw.registerBinding(
						{
							bindingId: "bind_slack_journey",
							platform: "slack",
							runtime: "local",
							generation: 1,
							credentials: {},
						},
						() => Effect.succeed(makeAdapter()),
					);
					const drainLayer = Layer.succeed(
						ChannelDrainService,
						makeChannelDrainService({
							storage,
							outbox: gw.outbox,
							streams: gw.streams,
							adapterFor: (id) => gw.adapters.get(id),
						}),
					);
					yield* Effect.gen(function* () {
						const svc = yield* ChannelDrainService;
						yield* svc.drain({ leaseOwner: "worker_after_restart" });
						yield* svc.drain({ leaseOwner: "worker_after_restart" });
					}).pipe(Effect.provide(drainLayer));
				}),
			).pipe(Effect.provide(TestClock.layer())),
		);

		expect(sentKeys).toHaveLength(1);
	});

	test("PlanGovernor persists Limited phase across SQLite restart, enforces exclusive ProbeLease, and wakes on settlement", async () => {
		const dir = makeTempDir("hh-journey-gov-recovery-");
		const dbPath = join(dir, "governor.sqlite");

		const nextProbeAtMs = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(1_760_000_000_000);
					const conn = yield* openSqliteDatabase(dbPath, "service");
					const gov = yield* makePlanGovernor({
						db: bunSqliteToSqlExecutor(conn),
						hostId: "host_gov_journey",
						defaultCapacity: 4,
					});
					const lease = yield* gov.acquireLease({
						requestId: "req_gov_1",
						profileId: PROFILE_ID,
						priority: "interactive",
					});
					yield* gov.recordLimitSignal({
						profileId: PROFILE_ID,
						kind: "rate_limited",
						retryAfterMs: 30_000,
						...(lease.attemptGeneration !== undefined
							? { attemptGeneration: lease.attemptGeneration }
							: {}),
					});
					yield* lease.release;
					const snap = yield* gov.profileLimitSnapshot(PROFILE_ID);
					expect(snap.phase).toBe("limited");
					expect(snap.nextProbeAtMs).toBeGreaterThan(1_760_000_000_000);
					return snap.nextProbeAtMs as number;
				}),
			).pipe(Effect.provide(TestClock.layer())),
		);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					yield* TestClock.setTime(nextProbeAtMs - 5_000);
					const conn = yield* openSqliteDatabase(dbPath, "service", { create: false });
					const gov = yield* makePlanGovernor({
						db: bunSqliteToSqlExecutor(conn),
						hostId: "host_gov_journey",
						defaultCapacity: 4,
					});
					const reloaded = yield* gov.profileLimitSnapshot(PROFILE_ID);
					expect(reloaded.phase).toBe("limited");

					yield* TestClock.adjust(Duration.millis(10_000));
					const due = yield* gov.profileState(PROFILE_ID);
					expect(due.probeDue).toBe(true);

					for (let attempt = 1; attempt <= LIMIT_PROBE_CONFIRMATION_COUNT; attempt++) {
						const isFinal = attempt === LIMIT_PROBE_CONFIRMATION_COUNT;
						yield* Effect.scoped(
							Effect.gen(function* () {
								const probe = yield* gov.acquireProbeLease({ profileId: PROFILE_ID });
								if (attempt === 1) {
									const concurrent = yield* Effect.exit(
										gov.acquireProbeLease({ profileId: PROFILE_ID }),
									);
									expect(Exit.isFailure(concurrent)).toBe(true);
									if (Exit.isFailure(concurrent)) {
										expect(String(concurrent.cause)).toContain(GovernorError.name);
									}
								}
								const settled = yield* probe.settle({ _tag: "Recovered" });
								expect(settled.applied).toBe(isFinal);
							}),
						);
						const snap = yield* gov.profileLimitSnapshot(PROFILE_ID);
						expect(snap.phase).toBe(isFinal ? "ok" : "limited");
					}

					const recovered = yield* gov.profileLimitSnapshot(PROFILE_ID);
					expect(recovered.phase).toBe("ok");
					const resumedLease = yield* gov.acquireLease({
						requestId: "req_gov_2",
						profileId: PROFILE_ID,
						priority: "interactive",
					});
					yield* resumedLease.release;
				}),
			).pipe(Effect.provide(TestClock.layer())),
		);
	});
});

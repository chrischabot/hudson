import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CarrierEffect,
	CarrierFailure,
	type CarrierOperation,
	type ChannelAdapterService,
	ChannelDrainService,
	channelProfile,
	classifyCarrierFailure,
	executeCarrierEffect,
	makeChannelDrainService,
	makeChannelGateway,
	makeInMemoryChannelStorage,
	prepareCarrierEffect,
	wakeDeadlineAt,
} from "@hudson/channels";
import { acquireSqliteChannelStorage } from "@hudson/channels/local";
import type { ChannelPlatform } from "@hudson/channels/profiles";
import { ChannelGatewayObject } from "@hudson/control";
import { toOwnedBytes } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { makeSqliteDO } from "../../apps/control/test/durable-fixture.ts";

const tempDirs: string[] = [];
const makeTempDir = (prefix: string) => {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
};

afterAll(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

const PLATFORMS: readonly ChannelPlatform[] = [
	"slack",
	"discord",
	"telegram",
	"whatsapp",
	"imessage",
];

function stubAdapter(
	platform: ChannelPlatform,
	bindingId: string,
	performImpl: ChannelAdapterService["perform"],
	reconcileImpl?: ChannelAdapterService["reconcile"],
): ChannelAdapterService {
	return {
		platform,
		bindingId,
		generation: 1,
		profile: channelProfile(platform),
		receive: () =>
			Effect.fail(new CarrierFailure({ code: "unsupported", message: "n/a", platform })),
		perform: performImpl,
		reconcile: reconcileImpl ?? (() => Effect.succeed({ kind: "unknown" as const })),
	};
}

describe("Slice 1: cross-carrier CarrierEffect algebra, durable stream leases/backoff, and unified ChannelDrainService", () => {
	test("two-phase CarrierEffect algebra enforces deterministic idempotency keys and WakeDeadlineMs on every retryable failure across all carriers", async () => {
		const nowMs = 1_760_000_000_000;
		for (const platform of PLATFORMS) {
			const bindingId = `bind_${platform}`;
			const op: CarrierOperation = {
				kind: "post",
				bindingId,
				generation: 1,
				conversation: `conv_${platform}`,
				cause: `out_${platform}:post`,
				markdown: `Hello ${platform}`,
				files: [],
			};
			const preparedA = prepareCarrierEffect(op);
			const preparedB = prepareCarrierEffect(op);
			const asEffect: CarrierEffect = preparedA;
			expect(asEffect.phase).toBe("prepared");
			expect(preparedA.idempotencyKey).toBe(preparedB.idempotencyKey);
			expect(preparedA.retryableOnAmbiguous).toBe(true);

			const throttled = classifyCarrierFailure(
				new CarrierFailure({
					code: "throttled",
					message: "429",
					platform,
					retryAfterMs: 4_500,
				}),
				nowMs,
				1_000,
			);
			expect(throttled.disposition).toBe("retry");
			expect(throttled.wakeAt).toBe(wakeDeadlineAt(nowMs + 4_500));

			const ambiguous = classifyCarrierFailure(
				new CarrierFailure({ code: "ambiguous", message: "timeout", platform }),
				nowMs,
				2_000,
			);
			expect(ambiguous.disposition).toBe("reconcile");
			expect(ambiguous.wakeAt).toBe(wakeDeadlineAt(nowMs + 2_000));

			const rejected = classifyCarrierFailure(
				new CarrierFailure({ code: "rejected", message: "400", platform }),
				nowMs,
				2_000,
			);
			expect(rejected.disposition).toBe("terminal");
			expect(rejected.wakeAt).toBeUndefined();

			const okAdapter = stubAdapter(platform, bindingId, () =>
				Effect.succeed({ kind: "sent" as const, ids: [`msg_${platform}_1`] }),
			);
			const settledOk = await Effect.runPromise(executeCarrierEffect(okAdapter, preparedA));
			expect(settledOk.phase).toBe("confirmed");
			if (settledOk.phase === "confirmed") {
				expect(settledOk.result).toEqual({ kind: "sent", ids: [`msg_${platform}_1`] });
			}

			const failAdapter = stubAdapter(platform, bindingId, () =>
				Effect.fail(
					new CarrierFailure({
						code: "unavailable",
						message: "503",
						platform,
						retryAfterMs: 3_000,
					}),
				),
			);
			const settledFail = await Effect.runPromise(executeCarrierEffect(failAdapter, preparedA));
			expect(settledFail.phase).toBe("failed");
			if (settledFail.phase === "failed") {
				expect(settledFail.disposition).toBe("retry");
				expect(typeof settledFail.wakeAt).toBe("number");
			}
		}
	});

	test("durable stream retryAttempt and nextAttemptAt survive SQLite close and reopen without volatile Maps", async () => {
		const dir = makeTempDir("hh-ch-durable-stream-");
		const dbPath = join(dir, "channels.sqlite");
		const key = toOwnedBytes(new Uint8Array(32).fill(7));

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const storage = yield* acquireSqliteChannelStorage(dbPath);
					const gw = yield* makeChannelGateway(storage, {
						accountId: "acct_durable_1",
						ingressKey: key,
						inboundPublicKey: () =>
							Effect.succeed({ key: toOwnedBytes(new Uint8Array(32).fill(2)), epoch: 1 }),
						hostFor: () => Effect.succeed("host_1"),
						managerNamed: () => Effect.succeed(null),
					});
					const failing = stubAdapter("slack", "bind_slack_1", (op) =>
						op.kind === "open"
							? Effect.succeed({ kind: "sent", ids: ["ts_1"] })
							: Effect.fail(
									new CarrierFailure({
										code: "throttled",
										message: "rate limited",
										platform: "slack",
										retryAfterMs: 5_000,
									}),
								),
					);
					yield* gw.registerBinding(
						{
							bindingId: "bind_slack_1",
							platform: "slack",
							runtime: "local",
							generation: 1,
							credentials: {},
						},
						() => Effect.succeed(failing),
					);
					yield* gw.streams.accept({
						bindingId: "bind_slack_1",
						frame: {
							t: "stream.open",
							outboundId: "out_durable_1",
							conversationId: "C123",
						},
						adapterFor: (id) => gw.adapters.get(id),
					});
					yield* gw.streams
						.accept({
							bindingId: "bind_slack_1",
							frame: {
								t: "stream.close",
								outboundId: "out_durable_1",
								finalMarkdown: "Final answer",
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
					const report = yield* Effect.gen(function* () {
						const svc = yield* ChannelDrainService;
						return yield* svc.drain({ leaseOwner: "worker_a" });
					}).pipe(Effect.provide(drainLayer));
					expect(report.nextWakeAt).not.toBeNull();
				}),
			),
		);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const reopened = yield* acquireSqliteChannelStorage(dbPath);
					const row = yield* reopened.read((state) =>
						Effect.succeed(state.streams.get("out_durable_1")),
					);
					expect(row).toBeDefined();
					expect(row?.nextAttemptAt).not.toBeNull();
					expect((row?.nextAttemptAt ?? 0) > 0).toBe(true);
					expect(row?.leaseOwner).toBeNull();
				}),
			),
		);
	});

	test("ChannelGatewayObject.alarm() drains queued outboxLedger rows (including postAgain fallback) via unified ChannelDrainService", async () => {
		const posted: string[] = [];
		let failCloseOnce = true;
		const sqliteDo = makeSqliteDO("bind_cf_drain");
		const obj = new ChannelGatewayObject(sqliteDo.cfState, {
			HUB_MASTER_KEY: "m".repeat(48),
			HOOK_URL_KEY: "h".repeat(48),
			CHANNEL_ADAPTER_FACTORY: (binding) =>
				Effect.succeed(
					stubAdapter("discord", binding.bindingId, (op) => {
						if (op.kind === "open") return Effect.succeed({ kind: "sent", ids: ["msg_open_1"] });
						if (op.kind === "close" && failCloseOnce) {
							failCloseOnce = false;
							return Effect.fail(
								new CarrierFailure({
									code: "rejected",
									message: "message deleted",
									platform: "discord",
								}),
							);
						}
						if (op.kind === "post") {
							posted.push(op.markdown);
							return Effect.succeed({ kind: "sent", ids: ["msg_again_1"] });
						}
						return Effect.succeed({ kind: "sent", ids: ["msg_ok"] });
					}),
				),
		});

		const regRes = await obj.fetch(
			new Request("https://control.internal/_internal/bindings", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					bindingId: "bind_cf_drain",
					accountId: "acct_cf_1",
					platform: "discord",
					runtime: "gateway",
					generation: 1,
					credentials: {},
				}),
			}),
		);
		expect(regRes.status).toBe(201);

		const gw = await obj.getGateway();
		await Effect.runPromise(
			gw.inner.outbox.post({
				outboundId: "out_cf_post_again",
				bindingId: "bind_cf_drain",
				conversationId: "chan_1",
				markdown: "Recovered postAgain body",
			}),
		);

		expect(posted).toEqual([]);
		await obj.alarm();
		expect(posted).toEqual(["Recovered postAgain body"]);

		const ledgerRow = await Effect.runPromise(
			gw.inner.storage.read((s) => Effect.succeed(s.outboxLedger.get("out_cf_post_again"))),
		);
		expect(ledgerRow?.state).toBe("sent");
	});

	test("ChannelDrainService respects active durable stream lease and drains once lease expires", async () => {
		const storage = makeInMemoryChannelStorage();
		const key = toOwnedBytes(new Uint8Array(32).fill(9));
		let closeCalls = 0;

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const gw = yield* makeChannelGateway(storage, {
						accountId: "acct_lease_1",
						ingressKey: key,
						inboundPublicKey: () =>
							Effect.succeed({ key: toOwnedBytes(new Uint8Array(32).fill(3)), epoch: 1 }),
						hostFor: () => Effect.succeed("host_1"),
						managerNamed: () => Effect.succeed(null),
					});
					const adapter = stubAdapter("telegram", "bind_tg_1", (op) => {
						if (op.kind === "open") return Effect.succeed({ kind: "sent", ids: ["tg_1"] });
						if (op.kind === "close") {
							closeCalls += 1;
							return Effect.succeed({ kind: "sent", ids: ["tg_1"] });
						}
						return Effect.succeed({ kind: "sent", ids: ["tg_post"] });
					});
					yield* gw.registerBinding(
						{
							bindingId: "bind_tg_1",
							platform: "telegram",
							runtime: "local",
							generation: 1,
							credentials: {},
						},
						() => Effect.succeed(adapter),
					);
					const now = yield* Clock.currentTimeMillis;
					yield* gw.streams.accept({
						bindingId: "bind_tg_1",
						frame: {
							t: "stream.open",
							outboundId: "out_lease_1",
							conversationId: "chat_1",
						},
						adapterFor: (id) => gw.adapters.get(id),
					});
					yield* storage.transact((s) =>
						Effect.sync(() => {
							const cur = s.streams.get("out_lease_1");
							if (!cur) return;
							s.streams.set("out_lease_1", {
								...cur,
								receivedRevision: 1,
								closed: true,
								leaseOwner: "other_worker",
								leaseExpiresAt: now + 30_000,
							});
						}),
					);
					const drain = makeChannelDrainService({
						storage,
						outbox: gw.outbox,
						streams: gw.streams,
						adapterFor: (id) => gw.adapters.get(id),
					});
					const deferred = yield* drain.drain({ leaseOwner: "worker_b" });
					expect(closeCalls).toBe(0);
					expect(deferred.streamsRepaired).toBe(0);
					expect(deferred.outcomes.some((o) => o._tag === "Deferred")).toBe(true);
					expect(deferred.nextWakeAt).not.toBeNull();

					yield* storage.transact((s) =>
						Effect.sync(() => {
							const cur = s.streams.get("out_lease_1");
							if (!cur) return;
							s.streams.set("out_lease_1", {
								...cur,
								leaseExpiresAt: now - 1,
							});
						}),
					);
					const completed = yield* drain.drain({ leaseOwner: "worker_b" });
					expect(closeCalls).toBe(1);
					expect(completed.streamsRepaired).toBe(1);
					expect(completed.outcomes.some((o) => o._tag === "Terminal")).toBe(true);
				}),
			),
		);
	});
});

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import {
	type CarrierFailure,
	type ChannelAdapterService,
	type DeliveryOutcome,
	earliestWakeDeadline,
	type WakeDeadlineMs,
	wakeDeadlineAt,
} from "./algebra.ts";
import { type ChannelOutboxService, OUTBOX_ABANDONMENT_MS } from "./outbox.ts";
import type { ChannelError } from "./profiles.ts";
import type { ChannelStorageService } from "./storage.ts";
import { REPAIR_CHECK_MS, runStreamRepair } from "./stream-repair.ts";
import type { ChannelStreamsService } from "./streams.ts";

const RETRYABLE_CHANNEL_ERRORS = new Set<string>([
	"storage_failed",
	"crypto_failed",
	"destination_unavailable",
	"rate_limited",
	"cas_conflict",
	"carrier_ambiguous",
	"carrier_transport",
]);
const RETRYABLE_CARRIER_FAILURES = new Set<string>([
	"unavailable",
	"throttled",
	"ambiguous",
	"transport_error",
]);

export function isRetryableReceiveFailure(failure: ChannelError | CarrierFailure): boolean {
	if (failure._tag === "ChannelError") return RETRYABLE_CHANNEL_ERRORS.has(failure.code);
	return (
		RETRYABLE_CARRIER_FAILURES.has(failure.code) ||
		(failure.statusCode !== undefined && (failure.statusCode >= 500 || failure.statusCode === 429))
	);
}

interface ChannelDrainOptions {
	readonly leaseOwner?: string;
	readonly includeOutbox?: boolean;
	readonly includeStreams?: boolean;
}

interface ChannelDrainReport {
	readonly outboxProcessed: number;
	readonly outboxAbandoned: number;
	readonly streamsRepaired: number;
	readonly nextWakeAt: WakeDeadlineMs | null;
	readonly outcomes: readonly DeliveryOutcome[];
}

interface ChannelDrainServiceApi {
	readonly drain: (
		options?: ChannelDrainOptions,
	) => Effect.Effect<ChannelDrainReport, ChannelError>;
}

export class ChannelDrainService extends Context.Service<
	ChannelDrainService,
	ChannelDrainServiceApi
>()("@hudson/channels/ChannelDrainService") {}

interface ChannelDrainPorts {
	readonly storage: ChannelStorageService;
	readonly outbox: ChannelOutboxService;
	readonly streams: ChannelStreamsService;
	readonly adapterFor: (bindingId: string) => Effect.Effect<ChannelAdapterService | undefined>;
}

export function makeChannelDrainService(ports: ChannelDrainPorts): ChannelDrainServiceApi {
	const drain: ChannelDrainServiceApi["drain"] = (options = {}) =>
		Effect.gen(function* () {
			const includeOutbox = options.includeOutbox ?? true;
			const includeStreams = options.includeStreams ?? true;
			const now = yield* Clock.currentTimeMillis;
			let nextWakeAt: WakeDeadlineMs | null = null;
			let outboxProcessed = 0;
			let outboxAbandoned = 0;
			let streamsRepaired = 0;
			const outcomes: DeliveryOutcome[] = [];

			if (includeOutbox) {
				const rows = yield* ports.storage.read((state) =>
					Effect.succeed(
						[...state.outboxLedger.values()]
							.filter((row) => row.state === "queued" || row.state === "sending")
							.sort(
								(a, b) =>
									a.createdAt - b.createdAt ||
									(a.outboundId < b.outboundId ? -1 : a.outboundId > b.outboundId ? 1 : 0),
							),
					),
				);
				const expired = rows.filter((row) => now >= row.createdAt + OUTBOX_ABANDONMENT_MS);
				const active = rows.filter((row) => now < row.createdAt + OUTBOX_ABANDONMENT_MS);

				const runRow = (outboundId: string) =>
					ports.outbox
						.run(
							outboundId,
							ports.adapterFor,
							options.leaseOwner !== undefined ? { leaseOwner: options.leaseOwner } : undefined,
						)
						.pipe(
							Effect.tap((outcome) =>
								Effect.sync(() => {
									if (outcome.state === "sent") {
										outboxProcessed += 1;
										outcomes.push({
											_tag: "Terminal",
											state: "sent",
											outboundId,
											...(outcome.platformMessageIds ? { ids: outcome.platformMessageIds } : {}),
										});
									} else if (outcome.state === "abandoned") {
										outboxAbandoned += 1;
										outcomes.push({
											_tag: "Terminal",
											state: "abandoned",
											outboundId,
										});
									} else {
										const wakeAt = wakeDeadlineAt(outcome.nextAttemptAt ?? now + REPAIR_CHECK_MS);
										nextWakeAt = earliestWakeDeadline(nextWakeAt, wakeAt);
										outcomes.push(
											outcome.inFlight
												? {
														_tag: "Deferred",
														outboundId,
														wakeAt,
														reason: "outbox_lease_active",
													}
												: {
														_tag: "RetryScheduled",
														outboundId,
														wakeAt,
														attempt: 1,
														reason: "outbox_retry",
													},
										);
									}
								}),
							),
							Effect.asVoid,
							Effect.catch((error) =>
								Effect.gen(function* () {
									const wakeAt = wakeDeadlineAt(now + REPAIR_CHECK_MS);
									nextWakeAt = earliestWakeDeadline(nextWakeAt, wakeAt);
									outcomes.push({
										_tag: "RetryScheduled",
										outboundId,
										wakeAt,
										attempt: 1,
										reason: error.message,
									});
									yield* Effect.logWarning(
										`Channel outbox drain of ${outboundId} failed: ${error.message}`,
									);
								}),
							),
						);

				// invariant(N9): expiry needs no carrier call, so rows past the 24 h window are abandoned ahead of every carrier lane and never wait behind a hanging carrier
				for (const row of expired) {
					yield* runRow(row.outboundId);
				}

				for (const row of active) {
					const dueAt =
						row.state === "queued" ? (row.nextAttemptAt ?? 0) : (row.sendingLeaseExpiresAt ?? 0);
					if (dueAt > now) {
						const wakeAt = wakeDeadlineAt(dueAt);
						nextWakeAt = earliestWakeDeadline(nextWakeAt, wakeAt);
						outcomes.push({
							_tag: "Deferred",
							outboundId: row.outboundId,
							wakeAt,
							reason: row.state === "queued" ? "outbox_backoff_active" : "outbox_lease_active",
						});
						continue;
					}
					yield* runRow(row.outboundId);
				}
			}

			if (includeStreams) {
				const streamReport = yield* runStreamRepair({
					storage: ports.storage,
					streams: ports.streams,
					adapterFor: ports.adapterFor,
				});
				streamsRepaired = streamReport.repaired;
				nextWakeAt = earliestWakeDeadline(nextWakeAt, streamReport.nextWakeAt);
				outcomes.push(...streamReport.outcomes);
			}

			return {
				outboxProcessed,
				outboxAbandoned,
				streamsRepaired,
				nextWakeAt,
				outcomes,
			};
		});

	return { drain };
}

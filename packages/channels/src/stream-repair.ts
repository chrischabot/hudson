import { computeRetryDelayMs, type RetryPolicy } from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import {
	CarrierFailure,
	type ChannelAdapterService,
	type DeliveryOutcome,
	earliestWakeDeadline,
	type WakeDeadlineMs,
	wakeDeadlineAt,
} from "./algebra.ts";
import { OUTBOX_ABANDONMENT_MS } from "./outbox.ts";
import type { ChannelError } from "./profiles.ts";
import type { ChannelStorageService } from "./storage.ts";
import type { ChannelStreamsService } from "./streams.ts";

const REPAIR_RETRY_POLICY: RetryPolicy = {
	kind: "steps",
	steps: [1_000, 5_000, 30_000, 120_000, 600_000],
	jitter: "none",
	capMs: 600_000,
	maxAttempts: Number.MAX_SAFE_INTEGER,
};

export const REPAIR_CHECK_MS = 1_000;

interface StreamRepairReport {
	readonly repaired: number;
	readonly nextWakeAt: WakeDeadlineMs | null;
	readonly outcomes: readonly DeliveryOutcome[];
}

export function runStreamRepair(ports: {
	readonly storage: ChannelStorageService;
	readonly streams: ChannelStreamsService;
	readonly adapterFor: (bindingId: string) => Effect.Effect<ChannelAdapterService | undefined>;
}): Effect.Effect<StreamRepairReport, ChannelError> {
	return Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis;
		const behind = yield* ports.storage.read((state) =>
			Effect.succeed(
				[...state.streams.values()].filter(
					(row) =>
						row.kind === "stream" &&
						row.appliedRevision < row.receivedRevision &&
						now < row.updatedAt + OUTBOX_ABANDONMENT_MS,
				),
			),
		);
		let nextWakeAt: WakeDeadlineMs | null = null;
		let repaired = 0;
		const outcomes: DeliveryOutcome[] = [];
		const scheduleWake = (at: number): WakeDeadlineMs => {
			const wake = wakeDeadlineAt(at);
			nextWakeAt = earliestWakeDeadline(nextWakeAt, wake);
			return wake;
		};
		for (const row of behind) {
			const { outboundId, bindingId } = row;
			const leaseUntil = row.leaseOwner != null ? (row.leaseExpiresAt ?? 0) : 0;
			const backoffUntil = row.nextAttemptAt ?? 0;
			if (ports.streams.busy(outboundId, now) || leaseUntil > now || backoffUntil > now) {
				const wakeAt = scheduleWake(Math.max(leaseUntil, backoffUntil, now + REPAIR_CHECK_MS));
				outcomes.push({
					_tag: "Deferred",
					outboundId,
					wakeAt,
					reason:
						ports.streams.busy(outboundId, now) || leaseUntil > now
							? "stream_lease_active"
							: "stream_backoff_active",
				});
				continue;
			}
			const adapter = yield* ports.adapterFor(bindingId);
			if (!adapter) {
				const wakeAt = scheduleWake(now + REPAIR_CHECK_MS);
				outcomes.push({
					_tag: "Deferred",
					outboundId,
					wakeAt,
					reason: "adapter_unavailable",
				});
				continue;
			}
			const result = yield* ports.streams.reconcileInterrupted({ outboundId, adapter }).pipe(
				Effect.map((accepted) => ({ ok: true as const, accepted })),
				Effect.catch((error) =>
					Effect.gen(function* () {
						const attempt = (row.retryAttempt ?? 0) + 1;
						const asked = error instanceof CarrierFailure ? error.retryAfterMs : undefined;
						const delay = asked ?? computeRetryDelayMs(REPAIR_RETRY_POLICY, { attempt }) ?? 600_000;
						const wakeAt = scheduleWake(now + delay);
						yield* ports.storage
							.transact((state) =>
								Effect.sync(() => {
									const cur = state.streams.get(outboundId);
									if (!cur) return;
									state.streams.set(outboundId, {
										...cur,
										retryAttempt: attempt,
										nextAttemptAt: Math.max(cur.nextAttemptAt ?? 0, wakeAt),
									});
								}),
							)
							.pipe(Effect.ignore);
						yield* Effect.logWarning(`Channel repair of ${outboundId} failed: ${error.message}`);
						return { ok: false as const, attempt, wakeAt, message: error.message };
					}),
				),
			);
			if (result.ok) {
				if (result.accepted.appliedRevision >= result.accepted.receivedRevision) {
					repaired += 1;
					outcomes.push({
						_tag: "Terminal",
						state: "applied",
						outboundId,
						ids: result.accepted.platformMessageIds,
					});
				} else {
					const fresh = yield* ports.storage.read((state) =>
						Effect.succeed(state.streams.get(outboundId)),
					);
					const wakeAt = scheduleWake(
						Math.max(fresh?.nextAttemptAt ?? 0, fresh?.leaseExpiresAt ?? 0, now + REPAIR_CHECK_MS),
					);
					outcomes.push({
						_tag: "Deferred",
						outboundId,
						wakeAt,
						reason: "stream_pending_revision",
					});
				}
			} else {
				outcomes.push({
					_tag: "RetryScheduled",
					outboundId,
					wakeAt: result.wakeAt,
					attempt: result.attempt,
					reason: result.message,
				});
			}
		}
		return { repaired, nextWakeAt, outcomes };
	});
}

import { computeRetryDelayMs, type RetryPolicy } from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { CarrierFailure, type ChannelAdapterService } from "./algebra.ts";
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

export function makeStreamRepair(ports: {
	readonly storage: ChannelStorageService;
	readonly streams: ChannelStreamsService;
	readonly adapterFor: (bindingId: string) => Effect.Effect<ChannelAdapterService | undefined>;
}): Effect.Effect<number | undefined, ChannelError> {
	const waiting = new Map<string, { readonly attempt: number; readonly until: number }>();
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
		const unfinished = new Set(behind.map((row) => row.outboundId));
		for (const id of waiting.keys()) if (!unfinished.has(id)) waiting.delete(id);
		let next: number | undefined;
		const again = (at: number) => {
			next = Math.min(next ?? at, at);
		};
		for (const { outboundId, bindingId } of behind) {
			const until = waiting.get(outboundId)?.until ?? 0;
			if (ports.streams.busy(outboundId, now) || until > now) {
				again(Math.max(until, now + REPAIR_CHECK_MS));
				continue;
			}
			const adapter = yield* ports.adapterFor(bindingId);
			if (!adapter) continue;
			yield* ports.streams.reconcileInterrupted({ outboundId, adapter }).pipe(
				Effect.catch((error) => {
					const attempt = (waiting.get(outboundId)?.attempt ?? 0) + 1;
					const asked = error instanceof CarrierFailure ? error.retryAfterMs : undefined;
					const delay = asked ?? computeRetryDelayMs(REPAIR_RETRY_POLICY, { attempt }) ?? 600_000;
					waiting.set(outboundId, { attempt, until: now + delay });
					again(now + delay);
					return Effect.logWarning(`Channel repair of ${outboundId} failed: ${error.message}`);
				}),
			);
		}
		return next;
	});
}

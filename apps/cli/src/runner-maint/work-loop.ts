import type { ThreadId } from "@hudson/protocol/ids";
import type { RpDeliverItem } from "@hudson/protocol/rp";
import type { DefaultNativeWorkRuntime } from "@hudson/runner/boot";
import type { RunOutcomeKind, ThreadEngineService } from "@hudson/runner/types";
import type { BlobStoreService } from "@hudson/store/blobs";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type { externalWorkEngine } from "../external-work.ts";
import type { makeChangeWatches } from "../runner-change-watch.ts";
import { publishChannelReplies } from "../runner-channel-mirror.ts";
import { publishClosedInteractions } from "../runner-interactions.ts";
import type { ThreadTimers } from "../runner-timers.ts";
import type { makeUsageForwarder } from "../runner-usage.ts";
import { commitOrFail, makeTaggedMaintError, wakeOf } from "./helpers.ts";
import type { WorkRuntimeState } from "./types.ts";
import {
	acceptWorkDelivery,
	idleCompactionAt,
	nextWakeDeadline,
	publishMissionTerminals,
	publishSettlementReceipts,
} from "./work-delivery.ts";

export function runWorkEventLoop(input: {
	readonly threadId: ThreadId;
	readonly ownerCopy: boolean;
	readonly journal: ThreadJournalService;
	readonly engine: ThreadEngineService | Effect.Success<ReturnType<typeof externalWorkEngine>>;
	readonly boot:
		| { readonly branch: "native"; readonly runtime: DefaultNativeWorkRuntime }
		| { readonly branch: "external" };
	readonly blobs: BlobStoreService;
	readonly timers: ThreadTimers;
	readonly changeWatches: ReturnType<typeof makeChangeWatches>;
	readonly usage: ReturnType<typeof makeUsageForwarder> | undefined;
	readonly changes: Queue.Queue<void>;
	readonly deliveries: readonly RpDeliverItem[] | undefined;
	readonly state: WorkRuntimeState;
	readonly invalidateAllMount: Effect.Effect<void>;
	readonly invalidateAssignedMount: Effect.Effect<void>;
}) {
	return Effect.gen(function* () {
		const receipts = yield* Effect.forEach(input.deliveries ?? [], (item) =>
			acceptWorkDelivery(input.journal, input.engine, input.blobs, item),
		);
		if (input.deliveries?.some((item) => item.kind === "abort")) {
			yield* input.invalidateAllMount;
		} else if (input.deliveries?.length) {
			yield* input.invalidateAssignedMount;
		}
		let turnsExecuted = 0;
		let lastOutcome: RunOutcomeKind | undefined;
		let unsentTries = 0;
		for (;;) {
			input.state.running = true;
			const drain = yield* input.engine.runPending();
			input.state.running = false;
			turnsExecuted += drain.turnsExecuted;
			lastOutcome = drain.lastOutcome ?? lastOutcome;
			if (
				!input.state.unloading &&
				(yield* input.timers.fireDue(input.engine, yield* Clock.currentTimeMillis)) > 0
			)
				continue;
			if (!input.state.unloading && input.state.session)
				yield* input.changeWatches
					.sweepDue(yield* Clock.currentTimeMillis)
					.pipe(
						Effect.catch((error) =>
							Effect.logWarning(`Change request watch not swept: ${String(error)}`),
						),
					);
			const idleAt = "compact" in input.engine ? yield* idleCompactionAt(input.journal) : null;
			if (
				idleAt !== null &&
				"compact" in input.engine &&
				idleAt <= (yield* Clock.currentTimeMillis) &&
				!input.state.unloading &&
				(yield* input.engine.compact({ mode: "idle" })).status === "queued"
			)
				continue;
			let deadline = yield* nextWakeDeadline(input.journal);
			if (input.state.session) {
				if (!input.ownerCopy) yield* publishMissionTerminals(input.journal, input.state.session);
				yield* publishSettlementReceipts(input.journal, input.state.session);
				yield* publishClosedInteractions(input.journal, input.state.session, (requestId, digest) =>
					commitOrFail(input.journal, [
						{ _tag: "RecordRequest", requestId, digest, state: "committed" },
					]),
				).pipe(
					Effect.catch((error) =>
						Effect.logWarning(`Interaction close not relayed yet: ${String(error)}`),
					),
				);
				if (input.usage) yield* input.usage.publish;
				yield* publishChannelReplies(input.journal, input.state.session, (requestId, digest) =>
					commitOrFail(input.journal, [
						{ _tag: "RecordRequest", requestId, digest, state: "committed" },
					]),
				).pipe(
					Effect.andThen(
						Effect.sync(() => {
							unsentTries = 0;
						}),
					),
					Effect.catch((error) =>
						Effect.gen(function* () {
							unsentTries += 1;
							const again =
								(yield* Clock.currentTimeMillis) + Math.min(60_000, 1_000 * 2 ** unsentTries);
							deadline = Math.min(deadline ?? again, again);
							yield* Effect.logWarning(`Channel reply not sent yet: ${String(error)}`);
						}),
					),
				);
				yield* input.state.session.notify("runner.wake", {
					wake: wakeOf(deadline),
					shortSleep: false,
				});
			}
			if (input.state.unloading || (!input.state.session && deadline === null)) break;
			const wait =
				deadline === null
					? Queue.take(input.changes)
					: Effect.raceFirst(
							Queue.take(input.changes),
							Effect.sleep(
								Math.max(0, Math.min(2_147_483_647, deadline - (yield* Clock.currentTimeMillis))),
							),
						);
			if (!input.state.session) {
				yield* wait;
				continue;
			}
			const disconnected = yield* Effect.raceFirst(
				wait.pipe(Effect.as(false)),
				input.state.session.closed.pipe(Effect.as(true)),
			);
			if (disconnected)
				return yield* Effect.fail(makeTaggedMaintError("storage", "Daemon session disconnected"));
		}
		if (input.state.session) yield* input.state.session.closeGracefully;
		if (input.boot.branch === "native") yield* input.boot.runtime.engine.close;
		yield* input.journal.finish;
		return {
			mode: "work" as const,
			threadId: input.threadId,
			receipts,
			turnsExecuted,
			lastOutcome,
		};
	});
}

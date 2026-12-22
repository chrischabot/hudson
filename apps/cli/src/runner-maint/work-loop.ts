import { earliestWakeDeadline, wakeDeadlineAt } from "@hudson/channels/algebra";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import type { ThreadId } from "@hudson/protocol/ids";
import type { RpDeliverItem } from "@hudson/protocol/rp";
import type { DefaultNativeWorkRuntime } from "@hudson/runner/boot";
import type { DaemonSessionService } from "@hudson/runner/rp";
import type { RunOutcomeKind, ThreadEngineService } from "@hudson/runner/types";
import type { BlobStoreService } from "@hudson/store/blobs";
import type { ThreadJournalService } from "@hudson/store/journal";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import type { externalWorkEngine } from "../external-work.ts";
import type { makeChangeWatches } from "../runner-change-watch.ts";
import { publishChannelReplies } from "../runner-channel-mirror.ts";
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

// invariant(AD-32 interaction withdrawal): an interaction the runner closes without an answer is relayed to the host once, after its close is durable, so every channel and shell withdraws the card even across a runner crash
function publishClosedInteractions(
	journal: ThreadJournalService,
	session: DaemonSessionService,
	record: (requestId: string, digest: string) => Effect.Effect<void, unknown>,
) {
	return Effect.gen(function* () {
		const rows = yield* journal.read((tx) =>
			tx.all<{ id: string; status: "cancelled" | "expired"; thread_id: string }>(
				`SELECT i.id, i.status, meta.thread_id FROM thread_interactions i JOIN thread_meta meta
				  WHERE i.status IN ('cancelled','expired')
				    AND NOT EXISTS(SELECT 1 FROM thread_requests q WHERE q.request_id = 'interaction-closed:' || i.id)
				  ORDER BY i.created_ms, i.id`,
			),
		);
		for (const row of rows) {
			yield* session.call("interaction.request", {
				interaction: { id: row.id, threadId: row.thread_id, status: row.status },
			});
			yield* record(`interaction-closed:${row.id}`, row.status);
		}
	});
}

function publishHarnessProblemNotices(
	journal: ThreadJournalService,
	session: NonNullable<WorkRuntimeState["session"]>,
) {
	return Effect.gen(function* () {
		const rows = yield* journal.read((tx) =>
			tx.all<{
				readonly id: number;
				readonly conversation_id: number;
				readonly created_ms: number;
				readonly payload_json: string;
			}>(
				`SELECT e.id, e.conversation_id, e.created_ms, e.payload_json
				 FROM thread_entries e
				 WHERE e.kind = 'notice'
				   AND e.search_text LIKE 'harness_problem:%'
				   AND NOT EXISTS (
				     SELECT 1 FROM thread_requests q WHERE q.request_id = 'problem-notice:' || e.id
				   )
				 ORDER BY e.id ASC
				 LIMIT 32`,
			),
		);
		for (const row of rows) {
			let parsed: Record<string, unknown>;
			try {
				parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
			} catch {
				continue;
			}
			if (parsed.kind !== "harness_problem") continue;
			const category = typeof parsed.category === "string" ? parsed.category : "other";
			const summary = typeof parsed.summary === "string" ? parsed.summary : "Problem reported";
			const blocking = parsed.blocking === true;
			const notice = {
				reportId: `prob_${row.id}`,
				entryId: row.id,
				category,
				summary,
				...(typeof parsed.toolName === "string" ? { toolName: parsed.toolName } : {}),
				...(typeof parsed.details === "string" ? { details: parsed.details } : {}),
				blocking,
				action: blocking ? "run_doctor" : "inspect_problem",
				diagnosticCommand: "hudson doctor",
				createdMs: row.created_ms,
			};
			yield* session
				.notify("runner.update", {
					conversationId: row.conversation_id,
					kind: "harness_problem",
					notice,
				})
				.pipe(Effect.ignore);
			const digest = sha256Hex(canonicalJson(notice));
			yield* commitOrFail(journal, [
				{
					_tag: "RecordRequest",
					requestId: `problem-notice:${row.id}`,
					digest,
					state: "committed",
				},
			]).pipe(Effect.ignore);
		}
	});
}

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
				yield* input.changeWatches.sweepDue(yield* Clock.currentTimeMillis).pipe(
					Effect.catch((error) =>
						Effect.gen(function* () {
							yield* Effect.logWarning(`Change request watch not swept: ${String(error)}`);
							if (input.state.session) {
								yield* input.state.session
									.notify("runner.update", {
										conversationId: 1,
										kind: "runtime_failure",
										category: "channel",
										source: "runner.change_watch",
										message: error instanceof Error ? error.message : String(error),
										action: "retry_or_inspect",
									})
									.pipe(Effect.ignore);
							}
						}),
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
				yield* publishHarnessProblemNotices(input.journal, input.state.session).pipe(Effect.ignore);
				if (!input.ownerCopy) yield* publishMissionTerminals(input.journal, input.state.session);
				yield* publishSettlementReceipts(input.journal, input.state.session);
				yield* publishClosedInteractions(input.journal, input.state.session, (requestId, digest) =>
					commitOrFail(input.journal, [
						{ _tag: "RecordRequest", requestId, digest, state: "committed" },
					]),
				).pipe(
					Effect.catch((error) =>
						Effect.gen(function* () {
							yield* Effect.logWarning(`Interaction close not relayed yet: ${String(error)}`);
							if (input.state.session) {
								yield* input.state.session
									.notify("runner.update", {
										conversationId: 1,
										kind: "runtime_failure",
										category: "delivery",
										source: "runner.interactions",
										message: error instanceof Error ? error.message : String(error),
										action: "retry_or_inspect",
									})
									.pipe(Effect.ignore);
							}
						}),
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
							const again = wakeDeadlineAt(
								(yield* Clock.currentTimeMillis) + Math.min(60_000, 1_000 * 2 ** unsentTries),
							);
							deadline = earliestWakeDeadline(deadline, again);
							yield* Effect.logWarning(`Channel reply not sent yet: ${String(error)}`);
							if (input.state.session) {
								yield* input.state.session
									.notify("runner.update", {
										conversationId: 1,
										kind: "runtime_failure",
										category: "channel",
										source: "runner.channel_reply",
										message: error instanceof Error ? error.message : String(error),
										action: "retry_or_inspect",
									})
									.pipe(Effect.ignore);
							}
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

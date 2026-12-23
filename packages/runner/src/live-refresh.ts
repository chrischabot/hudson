import type { ConversationId, ThreadId } from "@hudson/protocol/ids";
import type { ThreadJournalService, ThreadTaskRow } from "@hudson/store/journal";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { TOOL_TASK_KIND, TURN_TASK_KIND, type TurnLiveDeltaUpdate } from "./scheduler/types.ts";
import type { HudsonLiveViewState, LiveViewEvent, LiveViewPublisherService } from "./types.ts";

const LIVE_VIEW_CAPACITY = 256;
const LIVE_FRAME = "16 millis";

type LivePatch = Partial<
	Pick<
		HudsonLiveViewState,
		| "streaming"
		| "retrying"
		| "compacting"
		| "activeToolCount"
		| "partialText"
		| "partialThinking"
		| "partialViews"
		| "lastOutcome"
	>
>;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
	if (!raw) return {};
	try {
		const parsed: unknown = JSON.parse(raw);
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export function makeFallbackLiveViewPublisher(
	initial: HudsonLiveViewState,
): Effect.Effect<LiveViewPublisherService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const stateRef = yield* Ref.make(initial);
		const pubsub = yield* PubSub.sliding<LiveViewEvent>(LIVE_VIEW_CAPACITY);

		yield* Effect.addFinalizer(() => PubSub.shutdown(pubsub));

		const currentState: LiveViewPublisherService["currentState"] = () => Ref.get(stateRef);

		const publishState: LiveViewPublisherService["publishState"] = (next) =>
			Effect.gen(function* () {
				const updated = yield* Ref.modify(stateRef, (prev) => {
					const rev = Math.max(prev.rev + 1, next.rev);
					const snapshot: HudsonLiveViewState = {
						...next,
						rev,
					};
					return [snapshot, snapshot] as const;
				});
				const event: LiveViewEvent = {
					rev: updated.rev,
					cursor: updated.cursor,
					snapshot: updated,
				};
				yield* PubSub.publish(pubsub, event);
				return event;
			});

		const subscribe: LiveViewPublisherService["subscribe"] = () => Stream.fromPubSub(pubsub);

		return {
			currentState,
			publishState,
			subscribe,
		};
	});
}

export const makeLiveRefresh = (deps: {
	readonly journal: ThreadJournalService;
	readonly publisher: LiveViewPublisherService;
	readonly threadId: ThreadId;
}) =>
	Effect.gen(function* () {
		const { journal, publisher, threadId } = deps;
		const lock = yield* Semaphore.make(1);
		const frames = yield* Queue.sliding<void>(1);
		let waiting: TurnLiveDeltaUpdate | undefined;

		const publish = (patch: LivePatch | undefined): Effect.Effect<void> =>
			Effect.gen(function* () {
				const prev = yield* publisher.currentState();
				const snap = yield* journal
					.read((tx) => {
						const meta = tx.getMeta();
						const convId = meta.active_conversation_id;
						const latestEntry = tx.get<{ readonly id: number }>(
							"SELECT id FROM thread_entries WHERE conversation_id = ? ORDER BY id DESC LIMIT 1",
							convId,
						);
						const activeTurn = tx.get<ThreadTaskRow>(
							"SELECT * FROM thread_tasks WHERE conversation_id = ? AND kind = ? AND status IN ('queued', 'running', 'sleeping', 'parked') ORDER BY id ASC LIMIT 1",
							convId,
							TURN_TASK_KIND,
						);
						const activeTools =
							tx.get<{ readonly count: number }>(
								"SELECT COUNT(*) AS count FROM thread_tasks WHERE conversation_id = ? AND kind = ? AND status IN ('queued', 'running', 'parked')",
								convId,
								TOOL_TASK_KIND,
							)?.count ?? 0;
						const queuedCount =
							tx.get<{ readonly count: number }>(
								"SELECT COUNT(*) AS count FROM thread_submissions WHERE conversation_id = ? AND status = 'queued'",
								convId,
							)?.count ?? 0;
						const openInteractionCount =
							tx.get<{ readonly count: number }>(
								"SELECT COUNT(*) AS count FROM thread_interactions WHERE conversation_id = ? AND status = 'open'",
								convId,
							)?.count ?? 0;
						return {
							convId: convId as ConversationId,
							placementEpoch: meta.placement_epoch,
							headEntryId: latestEntry?.id ?? 0,
							activeTurn,
							activeTools,
							queuedCount,
							openInteractionCount,
						};
					})
					.pipe(Effect.catch(() => Effect.succeed(undefined)));

				if (!snap) return;

				const activeTurnInput = snap.activeTurn
					? parseJsonObject(snap.activeTurn.input_json)
					: undefined;
				const activeTurnMemo = snap.activeTurn
					? parseJsonObject(snap.activeTurn.memo_json)
					: undefined;
				const activeRunFirstEntryId =
					typeof activeTurnMemo?.firstEntryId === "number"
						? activeTurnMemo.firstEntryId
						: typeof activeTurnInput?.firstEntryId === "number"
							? activeTurnInput.firstEntryId
							: undefined;

				const nextPartialText = patch?.partialText ?? prev.partialText;
				const nextPartialThinking = patch?.partialThinking ?? prev.partialThinking;
				// invariant(07-streaming-ui-spec §6): a partial view outlives the model's answer until its call has a saved result, and never outlives its turn or a retry.
				const nextPartialViews =
					snap.activeTurn === undefined || patch?.retrying
						? []
						: (patch?.partialViews ?? prev.partialViews);
				const nextLiveSeq =
					patch?.streaming === true ||
					nextPartialText !== prev.partialText ||
					nextPartialThinking !== prev.partialThinking
						? prev.cursor.live + 1
						: prev.cursor.live;
				const lastOutcome = patch?.lastOutcome ?? prev.lastOutcome;

				yield* publisher.publishState({
					threadId,
					conversationId: snap.convId,
					rev: prev.rev + 1,
					cursor: {
						epoch: snap.placementEpoch,
						live: nextLiveSeq,
						head: snap.headEntryId,
					},
					streaming: patch?.streaming ?? prev.streaming,
					activeToolCount: patch?.activeToolCount ?? snap.activeTools,
					compacting: patch?.compacting ?? prev.compacting,
					retrying: patch?.retrying ?? prev.retrying,
					partialText: nextPartialText,
					partialThinking: nextPartialThinking,
					partialViews: nextPartialViews,
					...(snap.activeTurn !== undefined ? { activeRunTaskId: snap.activeTurn.id } : {}),
					...(activeRunFirstEntryId !== undefined ? { activeRunFirstEntryId } : {}),
					queuedCount: snap.queuedCount,
					openInteractionCount: snap.openInteractionCount,
					...(lastOutcome !== undefined ? { lastOutcome } : {}),
				});
			});

		// invariant(03-hudson-durable-engine-effect-v4-architecture.md §4.3): every token is a whole state, so a newer one replaces the one still waiting, and any other change is published at once and drops it.
		const refresh = (patch?: LivePatch): Effect.Effect<void> =>
			lock.withPermit(
				Effect.suspend(() => {
					const pending = waiting;
					waiting = undefined;
					return publish(pending || patch ? { ...pending, ...patch } : undefined);
				}),
			);
		const update = (next: TurnLiveDeltaUpdate): Effect.Effect<void> => {
			const text = next.partialText.length + next.partialThinking.length;
			if (!next.streaming || (text === 0 && !next.partialViews?.length)) return refresh(next);
			return Effect.suspend(() => {
				waiting = next;
				return Queue.offer(frames, undefined).pipe(Effect.asVoid);
			});
		};
		yield* Stream.fromQueue(frames).pipe(
			Stream.runForEach(() =>
				lock
					.withPermit(
						Effect.suspend(() => {
							const pending = waiting;
							waiting = undefined;
							return pending ? publish(pending) : Effect.void;
						}),
					)
					.pipe(Effect.andThen(Effect.sleep(LIVE_FRAME))),
			),
			Effect.forkScoped,
		);
		return { refresh, update };
	});

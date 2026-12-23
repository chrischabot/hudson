import {
	applyImmutable,
	type DeltaBatch,
	type DeltaError,
	diffRevisions,
} from "@hudson/protocol/delta";
import type { ConversationId, ThreadId } from "@hudson/protocol/ids";
import { DEFAULT_DELTA_LIMITS, type DeltaLimits } from "@hudson/protocol/limits";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import type {
	HudsonLiveViewState,
	HudsonViewCursor,
	LiveViewEvent,
	LiveViewPublisherService,
} from "./types.ts";

const DEFAULT_LIVE_VIEW_PUBSUB_CAPACITY = 256;

interface MakeLiveViewPublisherOptions {
	readonly initialState: HudsonLiveViewState;
	readonly capacity?: number;
	readonly deltaLimits?: DeltaLimits;
}

interface PublisherInternalState {
	readonly state: HudsonLiveViewState;
	readonly wire: Readonly<Record<string, unknown>>;
	readonly baseRev: number;
}

function normalizeCursor(cursor: HudsonViewCursor): HudsonViewCursor {
	return Object.freeze({
		epoch: Math.max(0, Math.trunc(cursor.epoch)),
		live: Math.max(0, Math.trunc(cursor.live)),
		head: Math.max(0, Math.trunc(cursor.head)),
	});
}

function normalizeLiveViewState(state: HudsonLiveViewState): HudsonLiveViewState {
	const rev = Math.max(0, Math.trunc(state.rev));
	const cursor = normalizeCursor({
		epoch: state.cursor.epoch,
		live: Math.max(rev, state.cursor.live),
		head: state.cursor.head,
	});
	const normalized: HudsonLiveViewState = {
		threadId: state.threadId,
		conversationId: state.conversationId,
		rev,
		cursor,
		streaming: state.streaming,
		activeToolCount: Math.max(0, Math.trunc(state.activeToolCount)),
		compacting: state.compacting,
		retrying: state.retrying,
		partialText: state.partialText,
		partialThinking: state.partialThinking,
		partialViews: state.partialViews,
		queuedCount: Math.max(0, Math.trunc(state.queuedCount)),
		openInteractionCount: Math.max(0, Math.trunc(state.openInteractionCount)),
		...(state.activeRunTaskId !== undefined ? { activeRunTaskId: state.activeRunTaskId } : {}),
		...(state.activeRunFirstEntryId !== undefined
			? { activeRunFirstEntryId: state.activeRunFirstEntryId }
			: {}),
		...(state.lastOutcome !== undefined ? { lastOutcome: state.lastOutcome } : {}),
	};
	return Object.freeze(normalized);
}

function toWireLiveViewObject(state: HudsonLiveViewState): Readonly<Record<string, unknown>> {
	const wire: Record<string, unknown> = {
		threadId: state.threadId,
		conversationId: state.conversationId,
		rev: state.rev,
		cursor: {
			epoch: state.cursor.epoch,
			live: state.cursor.live,
			head: state.cursor.head,
		},
		streaming: state.streaming,
		activeToolCount: state.activeToolCount,
		compacting: state.compacting,
		retrying: state.retrying,
		partialText: state.partialText,
		partialThinking: state.partialThinking,
		partialViews: state.partialViews,
		queuedCount: state.queuedCount,
		openInteractionCount: state.openInteractionCount,
	};
	if (state.activeRunTaskId !== undefined) {
		wire.activeRunTaskId = state.activeRunTaskId;
	}
	if (state.activeRunFirstEntryId !== undefined) {
		wire.activeRunFirstEntryId = state.activeRunFirstEntryId;
	}
	if (state.lastOutcome !== undefined) {
		wire.lastOutcome = state.lastOutcome;
	}
	return wire;
}

function sameLogicalLiveView(a: HudsonLiveViewState, b: HudsonLiveViewState): boolean {
	return (
		a.threadId === b.threadId &&
		a.conversationId === b.conversationId &&
		a.cursor.epoch === b.cursor.epoch &&
		a.cursor.head === b.cursor.head &&
		a.streaming === b.streaming &&
		a.activeToolCount === b.activeToolCount &&
		a.compacting === b.compacting &&
		a.retrying === b.retrying &&
		a.partialText === b.partialText &&
		a.partialThinking === b.partialThinking &&
		a.partialViews === b.partialViews &&
		a.activeRunTaskId === b.activeRunTaskId &&
		a.activeRunFirstEntryId === b.activeRunFirstEntryId &&
		a.queuedCount === b.queuedCount &&
		a.openInteractionCount === b.openInteractionCount &&
		a.lastOutcome === b.lastOutcome
	);
}

export function applyLiveViewEvent(
	current: HudsonLiveViewState | undefined,
	event: LiveViewEvent,
	limits: DeltaLimits = DEFAULT_DELTA_LIMITS,
): Effect.Effect<HudsonLiveViewState, DeltaError> {
	if (event.snapshot !== undefined) {
		return Effect.succeed(normalizeLiveViewState(event.snapshot));
	}
	if (current === undefined || event.delta === undefined) {
		return Effect.succeed(
			normalizeLiveViewState(
				current ?? {
					threadId: "" as ThreadId,
					conversationId: 1 as ConversationId,
					rev: event.rev,
					cursor: event.cursor,
					streaming: false,
					activeToolCount: 0,
					compacting: false,
					retrying: false,
					partialText: "",
					partialThinking: "",
					partialViews: [],
					queuedCount: 0,
					openInteractionCount: 0,
				},
			),
		);
	}
	const prevWire = toWireLiveViewObject(current);
	const batch = event.delta;
	return Effect.try({
		try: () => applyImmutable(prevWire, batch, limits),
		catch: (error) => error as DeltaError,
	}).pipe(Effect.map((applied) => normalizeLiveViewState(applied as HudsonLiveViewState)));
}

export function makeLiveViewPublisher(
	options: MakeLiveViewPublisherOptions,
): Effect.Effect<LiveViewPublisherService, never, Scope.Scope> {
	return Effect.gen(function* () {
		const initial = normalizeLiveViewState(options.initialState);
		const capacity = Math.max(1, Math.trunc(options.capacity ?? DEFAULT_LIVE_VIEW_PUBSUB_CAPACITY));
		const limits = options.deltaLimits ?? DEFAULT_DELTA_LIMITS;

		const stateRef = yield* Ref.make<PublisherInternalState>({
			state: initial,
			wire: toWireLiveViewObject(initial),
			baseRev: initial.rev,
		});
		// invariant(03-hudson-durable-engine-effect-v4-architecture.md §4.3): sliding bounded PubSub guarantees publishState never blocks the durable commit path on slow subscribers.
		const pubsub = yield* PubSub.sliding<LiveViewEvent>(capacity);
		const publishLock = yield* Semaphore.make(1);

		yield* Effect.addFinalizer(() => PubSub.shutdown(pubsub));

		const currentState: LiveViewPublisherService["currentState"] = () =>
			Ref.get(stateRef).pipe(Effect.map((entry) => entry.state));

		const publishState: LiveViewPublisherService["publishState"] = (rawNext) =>
			publishLock.withPermit(
				Effect.gen(function* () {
					const prev = yield* Ref.get(stateRef);
					const candidate = normalizeLiveViewState(rawNext);
					if (sameLogicalLiveView(prev.state, candidate) && candidate.rev <= prev.state.rev) {
						return {
							rev: prev.state.rev,
							cursor: prev.state.cursor,
							snapshot: prev.state,
						};
					}

					const nextRev = Math.max(prev.state.rev + 1, candidate.rev);
					const epochChanged = candidate.cursor.epoch !== prev.state.cursor.epoch;
					const nextState = normalizeLiveViewState({
						...candidate,
						rev: nextRev,
						cursor: {
							epoch: candidate.cursor.epoch,
							live: nextRev,
							head: candidate.cursor.head,
						},
					});
					const nextWire = toWireLiveViewObject(nextState);
					const nextBaseRev = epochChanged ? nextRev : prev.baseRev;

					const event: LiveViewEvent = epochChanged
						? {
								rev: nextRev,
								cursor: nextState.cursor,
								snapshot: nextState,
							}
						: {
								rev: nextRev,
								cursor: nextState.cursor,
								delta: computeSelfContainedDelta(
									prev.wire,
									nextWire,
									nextBaseRev,
									prev.state.rev,
									nextRev,
									limits,
								),
							};

					yield* Ref.set(stateRef, {
						state: nextState,
						wire: nextWire,
						baseRev: nextBaseRev,
					});
					yield* PubSub.publish(pubsub, event);
					return event;
				}),
			);

		const subscribe: LiveViewPublisherService["subscribe"] = () =>
			Stream.unwrap(
				Effect.gen(function* () {
					// invariant(03-hudson-durable-engine-effect-v4-architecture.md §4.3): subscribe before snapshotting Ref so no update between snapshot and live tail can be missed, and emit a full snapshot for every late joiner.
					const subscription = yield* PubSub.subscribe(pubsub);
					const initialEntry = yield* Ref.get(stateRef);
					const initialEvent: LiveViewEvent = {
						rev: initialEntry.state.rev,
						cursor: initialEntry.state.cursor,
						snapshot: initialEntry.state,
					};
					let lastDeliveredRev = initialEntry.state.rev;
					let lastDeliveredEpoch = initialEntry.state.cursor.epoch;

					const liveTail = Stream.fromSubscription(subscription).pipe(
						Stream.mapEffect(
							(incoming): Effect.Effect<LiveViewEvent | undefined> =>
								Effect.gen(function* () {
									if (
										incoming.cursor.epoch === lastDeliveredEpoch &&
										incoming.rev <= lastDeliveredRev
									) {
										return undefined;
									}
									if (incoming.snapshot !== undefined) {
										lastDeliveredRev = incoming.rev;
										lastDeliveredEpoch = incoming.cursor.epoch;
										return incoming;
									}
									const gapDetected =
										incoming.cursor.epoch !== lastDeliveredEpoch ||
										(incoming.delta !== undefined && incoming.delta.fromRev !== lastDeliveredRev);
									if (gapDetected) {
										const latest = yield* Ref.get(stateRef);
										lastDeliveredRev = latest.state.rev;
										lastDeliveredEpoch = latest.state.cursor.epoch;
										return {
											rev: latest.state.rev,
											cursor: latest.state.cursor,
											snapshot: latest.state,
										};
									}
									lastDeliveredRev = incoming.rev;
									lastDeliveredEpoch = incoming.cursor.epoch;
									return incoming;
								}),
						),
						Stream.filter((item): item is LiveViewEvent => item !== undefined),
					);

					return Stream.concat(Stream.make(initialEvent), liveTail);
				}),
			);

		return {
			currentState,
			publishState,
			subscribe,
		};
	});
}

function computeSelfContainedDelta(
	prevWire: Readonly<Record<string, unknown>>,
	nextWire: Readonly<Record<string, unknown>>,
	baseRev: number,
	fromRev: number,
	toRev: number,
	limits: DeltaLimits,
): DeltaBatch {
	try {
		return diffRevisions(prevWire, nextWire, { baseRev, fromRev, toRev }, limits);
	} catch {
		return {
			v: 1,
			baseRev,
			fromRev,
			toRev,
			pathTable: [],
			ops: [{ op: "r", value: nextWire }],
		};
	}
}

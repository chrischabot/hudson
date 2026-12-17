import { computeRetryDelayMs, type RetryPolicy } from "@hudson/shared/timing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { messageContactDigest } from "./contacts.ts";
import { ChannelError } from "./profiles.ts";
import {
	type ChannelStorageService,
	contactSnapshotKey,
	type ListenerQueuedFrameRecord,
	type ListenerSessionRecord,
} from "./storage.ts";

const LISTENER_RECONNECT_BACKOFF: RetryPolicy = {
	kind: "exponential",
	initialMs: 1_000,
	factor: 2,
	capMs: 60_000,
	jitter: "none",
	maxAttempts: 100,
};

export interface ListenerIdentity {
	readonly accountId: string;
	readonly hostId: string;
	readonly bindingId: string;
	readonly generation: number;
}

export interface ListenerContactPage {
	readonly snapshot: string;
	readonly part: number;
	readonly final: boolean;
	readonly contacts: readonly { readonly recipient: string; readonly since: number | null }[];
}

export interface ChannelListenerService {
	readonly bindSession: (
		identity: ListenerIdentity,
	) => Effect.Effect<ListenerSessionRecord, ChannelError>;
	readonly enqueueWithCursor: (params: {
		readonly identity: ListenerIdentity;
		readonly eventId: string;
		readonly kind: "event" | "contacts" | "parsed";
		readonly payload: unknown;
		readonly nextCursor?: string;
	}) => Effect.Effect<ListenerQueuedFrameRecord, ChannelError>;
	readonly nextInFlight: (
		identity: ListenerIdentity,
	) => Effect.Effect<ListenerQueuedFrameRecord | null, ChannelError>;
	readonly acknowledgeFrame: (params: {
		readonly identity: ListenerIdentity;
		readonly eventId: string;
	}) => Effect.Effect<boolean, ChannelError>;
	readonly releaseInFlight: (params: {
		readonly identity: ListenerIdentity;
		readonly eventId: string;
	}) => Effect.Effect<void>;
	readonly currentCursor: (
		identity: ListenerIdentity,
	) => Effect.Effect<string | null, ChannelError>;
	readonly applyContactSnapshotPage: (params: {
		readonly identity: ListenerIdentity;
		readonly page: ListenerContactPage;
	}) => Effect.Effect<{ readonly activated: boolean; readonly storedCount: number }, ChannelError>;
	readonly computeReconnectDelayMs: (attempt: number) => number;
}

export function makeChannelListener(storage: ChannelStorageService): ChannelListenerService {
	const inFlightByBinding = new Map<
		string,
		{ readonly eventId: string; readonly generation: number }
	>();

	const assertActiveSession = (
		session: ListenerSessionRecord | undefined,
		identity: ListenerIdentity,
	): Effect.Effect<ListenerSessionRecord, ChannelError> => {
		// invariant(AD-32): listener operations are fenced by account, host, bindingId, and generation
		if (
			!session?.live ||
			session.accountId !== identity.accountId ||
			session.hostId !== identity.hostId ||
			session.bindingId !== identity.bindingId ||
			session.generation !== identity.generation
		) {
			return Effect.fail(
				new ChannelError({
					code: "generation_stale",
					message: `Listener session fenced for ${identity.bindingId}@${identity.generation}`,
				}),
			);
		}
		return Effect.succeed(session);
	};

	const bindSession: ChannelListenerService["bindSession"] = (identity) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			return yield* storage.transact((state) =>
				Effect.gen(function* () {
					const existing = state.listenerSessions.get(identity.bindingId);
					if (existing && existing.generation > identity.generation) {
						return yield* Effect.fail(
							new ChannelError({
								code: "generation_stale",
								message: `Cannot bind older generation ${identity.generation} over ${existing.generation}`,
							}),
						);
					}
					if (existing && existing.generation < identity.generation) {
						state.listenerQueue = state.listenerQueue.filter(
							(f) => f.bindingId !== identity.bindingId || f.generation >= identity.generation,
						);
						inFlightByBinding.delete(identity.bindingId);
					}
					const next: ListenerSessionRecord = {
						bindingId: identity.bindingId,
						accountId: identity.accountId,
						hostId: identity.hostId,
						generation: identity.generation,
						live: true,
						cursor: existing?.generation === identity.generation ? existing.cursor : null,
						activeContactSnapshot:
							existing?.generation === identity.generation ? existing.activeContactSnapshot : null,
						updatedAt: now,
					};
					state.listenerSessions.set(identity.bindingId, next);
					return next;
				}),
			);
		});

	const enqueueWithCursor: ChannelListenerService["enqueueWithCursor"] = (params) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			return yield* storage.transact((state) =>
				Effect.gen(function* () {
					const session = yield* assertActiveSession(
						state.listenerSessions.get(params.identity.bindingId),
						params.identity,
					);
					// invariant(AD-32): persist provider cursor and queued listener frame atomically in one transaction
					const dup = state.listenerQueue.find(
						(f) =>
							f.bindingId === params.identity.bindingId &&
							f.generation === params.identity.generation &&
							f.eventId === params.eventId,
					);
					if (dup) return dup;
					state.listenerQueueSeq += 1;
					const record: ListenerQueuedFrameRecord = {
						seq: state.listenerQueueSeq,
						bindingId: params.identity.bindingId,
						generation: params.identity.generation,
						eventId: params.eventId,
						kind: params.kind,
						payloadJson: JSON.stringify(params.payload),
						createdAt: now,
					};
					state.listenerQueue.push(record);
					if (params.nextCursor !== undefined) {
						state.listenerSessions.set(params.identity.bindingId, {
							...session,
							cursor: params.nextCursor,
							updatedAt: now,
						});
					}
					return record;
				}),
			);
		});

	const nextInFlight: ChannelListenerService["nextInFlight"] = (identity) =>
		storage.read((state) =>
			Effect.gen(function* () {
				yield* assertActiveSession(state.listenerSessions.get(identity.bindingId), identity);
				// invariant(AD-32): strictly FIFO 1 in-flight frame per binding
				const currentInFlight = inFlightByBinding.get(identity.bindingId);
				if (currentInFlight !== undefined) {
					return null;
				}
				const next = state.listenerQueue
					.filter((f) => f.bindingId === identity.bindingId && f.generation === identity.generation)
					.sort((a, b) => a.seq - b.seq)[0];
				if (!next) return null;
				inFlightByBinding.set(identity.bindingId, {
					eventId: next.eventId,
					generation: identity.generation,
				});
				return next;
			}),
		);

	const acknowledgeFrame: ChannelListenerService["acknowledgeFrame"] = (params) =>
		storage.transact((state) =>
			Effect.gen(function* () {
				yield* assertActiveSession(
					state.listenerSessions.get(params.identity.bindingId),
					params.identity,
				);
				const idx = state.listenerQueue.findIndex(
					(f) =>
						f.bindingId === params.identity.bindingId &&
						f.generation === params.identity.generation &&
						f.eventId === params.eventId,
				);
				if (idx === -1) return false;
				state.listenerQueue.splice(idx, 1);
				const currentInFlight = inFlightByBinding.get(params.identity.bindingId);
				if (
					currentInFlight &&
					currentInFlight.eventId === params.eventId &&
					currentInFlight.generation === params.identity.generation
				) {
					inFlightByBinding.delete(params.identity.bindingId);
				}
				return true;
			}),
		);

	const releaseInFlight: ChannelListenerService["releaseInFlight"] = (params) =>
		Effect.sync(() => {
			const current = inFlightByBinding.get(params.identity.bindingId);
			if (
				current &&
				current.eventId === params.eventId &&
				current.generation === params.identity.generation
			) {
				inFlightByBinding.delete(params.identity.bindingId);
			}
		});

	const currentCursor: ChannelListenerService["currentCursor"] = (identity) =>
		storage.read((state) =>
			Effect.gen(function* () {
				const session = yield* assertActiveSession(
					state.listenerSessions.get(identity.bindingId),
					identity,
				);
				return session.cursor;
			}),
		);

	const applyContactSnapshotPage: ChannelListenerService["applyContactSnapshotPage"] = (params) =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			return yield* storage.transact((state) =>
				Effect.gen(function* () {
					const session = yield* assertActiveSession(
						state.listenerSessions.get(params.identity.bindingId),
						params.identity,
					);
					for (const c of params.page.contacts) {
						const digest = messageContactDigest(params.identity.bindingId, c.recipient);
						state.contactSnapshots.set(
							contactSnapshotKey(params.identity.bindingId, params.page.snapshot, digest),
							{
								bindingId: params.identity.bindingId,
								snapshot: params.page.snapshot,
								digest,
								since: c.since,
							},
						);
					}
					if (params.page.final) {
						state.listenerSessions.set(params.identity.bindingId, {
							...session,
							activeContactSnapshot: params.page.snapshot,
							updatedAt: now,
						});
					}
					return {
						activated: params.page.final,
						storedCount: params.page.contacts.length,
					};
				}),
			);
		});

	const computeReconnectDelayMs = (attempt: number): number =>
		computeRetryDelayMs(LISTENER_RECONNECT_BACKOFF, { attempt }) ?? 60_000;

	return {
		bindSession,
		enqueueWithCursor,
		nextInFlight,
		acknowledgeFrame,
		releaseInFlight,
		currentCursor,
		applyContactSnapshotPage,
		computeReconnectDelayMs,
	};
}

import { canonicalJson } from "@hudson/protocol/canonical";
import { decodeEnvelope, readUtf8Json, type WireHeader } from "@hudson/protocol/codec";
import { encodeFramedEnvelope, FrameDecoder } from "@hudson/protocol/frame";
import {
	SSP_PROTOCOL_MAJOR,
	SSP_PROTOCOL_MINOR,
	SspErrorPayload,
	SspSubscriptionCursor,
	sspSessionDefaults,
} from "@hudson/protocol/ssp";
import { mintUuidv7 } from "@hudson/shared/identity";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { LinkRefusalError, type SspCutoverError, TransportError } from "./errors.ts";
import {
	type CarrierCandidate,
	type CarrierDialFn,
	createHostLink,
	createLinkAccountLatch,
	createSspSessionPool,
	type LinkAccountLatch,
	type LinkState,
	type OpenCarrierPort,
	type SspSubFrame,
	type SspWireAdapter,
} from "./transport.ts";

export interface SspByteChannel {
	readonly send: (bytes: Uint8Array<ArrayBuffer>) => void;
	readonly listen: (
		onBytes: (bytes: Uint8Array<ArrayBuffer>) => void,
		onClose: (reason: string) => void,
	) => void;
	readonly close: () => void;
	readonly auth?: string;
}

export type SspByteDialer = (
	candidate: CarrierCandidate,
	signal: AbortSignal,
) => Effect.Effect<SspByteChannel, TransportError | LinkRefusalError>;

interface SspWire extends OpenCarrierPort, SspWireAdapter {
	readonly start: (
		deliver: (frame: SspSubFrame) => Effect.Effect<void, unknown>,
	) => Effect.Effect<void>;
	readonly closed: Deferred.Deferred<void>;
}

const decodeError = Schema.decodeUnknownOption(SspErrorPayload);
const decodeCursor = Schema.decodeUnknownOption(SspSubscriptionCursor);

const cursorSeq = (cursor: SspSubscriptionCursor): number => {
	const fields = cursor as Readonly<Record<string, unknown>>;
	for (const key of ["seq", "live", "rev", "offset"]) {
		const value = fields[key];
		if (typeof value === "number") return value;
	}
	return 0;
};

const decodeBody = (body: Uint8Array): unknown => {
	if (body.byteLength === 0) return null;
	try {
		return readUtf8Json(body);
	} catch {
		return body;
	}
};

function openSspWire(
	channel: SspByteChannel,
	candidate: CarrierCandidate,
	requestedFeatures: readonly string[],
): Effect.Effect<SspWire, TransportError> {
	return Effect.gen(function* () {
		const id = `${candidate.carrier}:${candidate.address}:${yield* mintUuidv7}`;
		const lost = (code: string, message: string, retryable = true) =>
			new TransportError({
				code,
				message,
				retryable,
				carrier: candidate.carrier,
				hostId: candidate.hostId,
			});
		const frames = yield* Queue.unbounded<SspSubFrame, Cause.Done>();
		const closed = yield* Deferred.make<void>();
		const helloAck = yield* Deferred.make<
			{ readonly features: readonly string[]; readonly maxCalls: number },
			TransportError
		>();
		const calls = new Map<number, Deferred.Deferred<unknown, TransportError>>();
		const pongs = new Map<number, Deferred.Deferred<void>>();
		const decoder = new FrameDecoder();
		let nextId = 1;
		let shut = false;

		const shutdown = (reason: string) => {
			if (shut) return;
			shut = true;
			const error = lost("disconnected", reason);
			for (const pending of calls.values()) Deferred.doneUnsafe(pending, Exit.fail(error));
			calls.clear();
			Deferred.doneUnsafe(helloAck, Exit.fail(error));
			Queue.endUnsafe(frames);
			Deferred.doneUnsafe(closed, Exit.void);
		};
		const send = (header: WireHeader) =>
			Effect.suspend(() => {
				if (shut) return Effect.fail(lost("disconnected", "SSP carrier is closed"));
				let frame: Uint8Array<ArrayBuffer>;
				try {
					frame = encodeFramedEnvelope(header);
				} catch (cause) {
					return Effect.fail(
						lost("encode_failed", cause instanceof Error ? cause.message : String(cause), false),
					);
				}
				try {
					channel.send(frame);
					return Effect.void;
				} catch (cause) {
					shutdown(cause instanceof Error ? cause.message : String(cause));
					return Effect.fail(lost("disconnected", "SSP carrier write failed"));
				}
			});

		const receive = (header: WireHeader, body: Uint8Array) => {
			switch (header.t) {
				case "hello.ack": {
					const features = Array.isArray(header.features) ? header.features.map(String) : [];
					const maxCalls =
						typeof header.calls === "number" ? header.calls : sspSessionDefaults.calls;
					Deferred.doneUnsafe(helloAck, Exit.succeed({ features, maxCalls }));
					return;
				}
				case "bye": {
					const reason = String(header.reason ?? "closed");
					Deferred.doneUnsafe(helloAck, Exit.fail(lost("refused", reason, false)));
					channel.close();
					shutdown(reason);
					return;
				}
				case "res": {
					const pending = calls.get(Number(header.id));
					if (!pending) return;
					calls.delete(Number(header.id));
					if (header.ok === true) {
						Deferred.doneUnsafe(pending, Exit.succeed(header.result));
						return;
					}
					const error = Option.getOrUndefined(decodeError(header.error));
					Deferred.doneUnsafe(
						pending,
						Exit.fail(
							lost(error?.code ?? "protocol", error?.message ?? "Invalid SSP error result", false),
						),
					);
					return;
				}
				case "snap":
				case "upd": {
					const cursor = Option.getOrUndefined(decodeCursor(header.cursor));
					if (!cursor) return;
					const sid = Number(header.sid);
					const encoded = canonicalJson(cursor);
					Queue.offerUnsafe(
						frames,
						header.t === "snap"
							? {
									kind: "SNAP",
									sid,
									seq: cursorSeq(cursor),
									state: decodeBody(body),
									stale: header.mode === "reset",
									cursor: encoded,
								}
							: {
									kind: "UPDATE",
									sid,
									seq: Number(header.n),
									delta: decodeBody(body),
									cursor: encoded,
								},
					);
					return;
				}
				case "end":
					Queue.offerUnsafe(frames, {
						kind: "END",
						sid: Number(header.sid),
						seq: 0,
						reason: String(header.reason ?? "ended"),
					});
					return;
				case "ping":
					Effect.runFork(send({ t: "pong", n: Number(header.n) }).pipe(Effect.ignore));
					return;
				case "pong": {
					const waiter = pongs.get(Number(header.n));
					pongs.delete(Number(header.n));
					if (waiter) Deferred.doneUnsafe(waiter, Exit.void);
					return;
				}
			}
		};

		channel.listen(
			(bytes) => {
				try {
					decoder.push(bytes, (raw) => {
						const envelope = decodeEnvelope(raw);
						receive(envelope.header, envelope.body);
					});
				} catch (cause) {
					channel.close();
					shutdown(cause instanceof Error ? cause.message : "Malformed SSP frame");
				}
			},
			(reason) => shutdown(reason),
		);

		yield* send({
			t: "hello",
			protocol: SSP_PROTOCOL_MAJOR,
			minor: SSP_PROTOCOL_MINOR,
			role: "client",
			features: [...requestedFeatures],
			compression: [],
			calls: sspSessionDefaults.calls,
			limits: sspSessionDefaults.limits,
			time: yield* Clock.currentTimeMillis,
			...(channel.auth !== undefined ? { auth: channel.auth } : {}),
		});
		const negotiated = yield* Deferred.await(helloAck).pipe(
			Effect.tapError(() => Effect.sync(() => channel.close())),
		);

		const wire: SspWire = {
			id,
			carrier: candidate.carrier,
			address: candidate.address,
			hostId: candidate.hostId,
			closed,
			start: (deliver) =>
				Stream.fromQueue(frames).pipe(
					Stream.runForEach((frame) => deliver(frame).pipe(Effect.ignore)),
					Effect.forkDetach,
					Effect.asVoid,
				),
			hello: () => Effect.succeed(negotiated),
			subscribe: (sid, topic, cursor) =>
				send({ t: "sub", sid, channel: topic, ...(cursor ? { from: JSON.parse(cursor) } : {}) }),
			unsubscribe: (sid) => send({ t: "unsub", sid }),
			ack: (sid, n) => send({ t: "ack", sid, n }).pipe(Effect.ignore),
			call: (method, params, options) =>
				Effect.suspend(() => {
					const callId = nextId++;
					const result = Deferred.makeUnsafe<unknown, TransportError>();
					calls.set(callId, result);
					const cancel = () => {
						if (!calls.delete(callId)) return;
						Effect.runFork(send({ t: "cancel", id: callId }).pipe(Effect.ignore));
						Deferred.doneUnsafe(result, Exit.fail(lost("aborted", `${method} cancelled`, false)));
					};
					if (!options.mutation) options.signal?.addEventListener("abort", cancel, { once: true });
					return send({
						t: "call",
						id: callId,
						method,
						params: params ?? {},
						...(options.requestId !== undefined ? { requestId: options.requestId } : {}),
					}).pipe(
						Effect.andThen(Deferred.await(result)),
						Effect.ensuring(
							Effect.sync(() => {
								calls.delete(callId);
								options.signal?.removeEventListener("abort", cancel);
							}),
						),
					);
				}),
			ping: (nonce) =>
				Effect.suspend(() => {
					const n = nextId++;
					const pong = Deferred.makeUnsafe<void>();
					pongs.set(n, pong);
					return send({ t: "ping", n }).pipe(
						Effect.andThen(Deferred.await(pong)),
						Effect.as(nonce),
						Effect.ensuring(Effect.sync(() => pongs.delete(n))),
					);
				}),
			close: () =>
				Effect.sync(() => {
					channel.close();
					shutdown("closed");
				}),
		};
		return wire;
	});
}

interface SspChannelFrame {
	readonly kind: "snap" | "update";
	readonly cursor: SspSubscriptionCursor;
	readonly body: unknown;
	readonly reset: boolean;
}

export interface SspSession {
	readonly hostId: string;
	readonly status: SubscriptionRef.SubscriptionRef<LinkState>;
	readonly features: SubscriptionRef.SubscriptionRef<readonly string[]>;
	readonly negotiatedFeatures: () => Effect.Effect<readonly string[]>;
	readonly subscribe: (
		channel: string,
		options?: { readonly from?: SspSubscriptionCursor },
	) => Stream.Stream<SspChannelFrame, TransportError>;
	readonly read: <T = unknown>(
		method: string,
		params?: unknown,
		options?: { readonly signal?: AbortSignal; readonly deadlineMs?: number },
	) => Effect.Effect<T, TransportError>;
	readonly mutate: <T = unknown>(
		method: string,
		params: unknown,
		requestId: string,
		options?: {
			readonly signal?: AbortSignal;
			readonly timeoutMs?: number;
			readonly deadlineMs?: number;
		},
	) => Effect.Effect<T, TransportError>;
	readonly upgrade: (
		candidates: readonly CarrierCandidate[],
		deadlineMs?: number,
	) => Effect.Effect<boolean>;
}

interface SspSessionConfig {
	readonly hostId: string;
	readonly dial: SspByteDialer;
	readonly candidates: Effect.Effect<readonly CarrierCandidate[]>;
	readonly features?: readonly string[];
	readonly accountLatch?: LinkAccountLatch;
	readonly hubUplinkLive?: Effect.Effect<boolean>;
	readonly hostHubOnline?: Effect.Effect<boolean>;
}

const wireJson = (params: unknown): unknown =>
	params === undefined ? {} : JSON.parse(JSON.stringify(params));

const reconnectable = (error: unknown) =>
	error instanceof TransportError &&
	(error.code === "disconnected" || error.code === "no_active_session");

export function makeSspSession(
	config: SspSessionConfig,
): Effect.Effect<SspSession, never, Scope.Scope> {
	return Effect.gen(function* () {
		const accountLatch = config.accountLatch ?? (yield* createLinkAccountLatch(config.hostId));
		const requestedFeatures = config.features ?? ["rtc"];
		const dial: CarrierDialFn = (candidate, signal) =>
			config
				.dial(candidate, signal)
				.pipe(Effect.flatMap((channel) => openSspWire(channel, candidate, requestedFeatures)));
		const link = yield* createHostLink({ hostId: config.hostId, dial, accountLatch });
		const pool = yield* createSspSessionPool();
		const generation = yield* SubscriptionRef.make(0);
		const live = yield* SubscriptionRef.make(false);
		const features = yield* SubscriptionRef.make<readonly string[]>([]);
		const awaitLive = SubscriptionRef.changes(live).pipe(
			Stream.filter((up) => up),
			Stream.runHead,
		);

		const attach = (wire: SspWire, initial: boolean) =>
			Effect.gen(function* () {
				if (initial) {
					yield* pool.attachInitial(wire);
					yield* wire.start(pool.deliverActiveFrame);
					return;
				}
				const handle = yield* pool.beginCutover(wire);
				yield* wire.start((frame) =>
					pool
						.activeAdapterId()
						.pipe(
							Effect.flatMap((active) =>
								active === wire.id
									? pool.deliverActiveFrame(frame)
									: handle.deliverCandidateFrame(frame),
							),
						),
				);
				yield* Deferred.await(wire.closed).pipe(
					Effect.andThen(handle.failCandidate("Candidate carrier closed during resume")),
					Effect.forkDetach,
				);
				yield* handle.awaitCutover();
			});

		const routeLock = yield* Semaphore.make(1);
		const publishLive = (wire: SspWire) =>
			Effect.gen(function* () {
				const negotiated = yield* wire.hello("", requestedFeatures).pipe(Effect.option);
				yield* SubscriptionRef.set(
					features,
					Option.isSome(negotiated) ? negotiated.value.features : [],
				);
				yield* SubscriptionRef.update(generation, (n) => n + 1);
				yield* SubscriptionRef.set(live, true);
			});

		const supervise = Effect.gen(function* () {
			let attached = false;
			for (;;) {
				const candidates = yield* config.candidates;
				const connected = yield* Effect.exit(
					Effect.scoped(
						link.connect(candidates, {
							hubUplinkLive: config.hubUplinkLive ? yield* config.hubUplinkLive : true,
							hostHubOnline: config.hostHubOnline ? yield* config.hostHubOnline : true,
						}),
					),
				);
				if (Exit.isFailure(connected)) {
					const error = Option.getOrUndefined(Exit.findErrorOption(connected));
					if (error instanceof LinkRefusalError && error.terminal) return;
					const state = yield* SubscriptionRef.get(link.status);
					yield* Effect.sleep(Duration.millis(state.state === "reconnecting" ? state.delayMs : 0));
					continue;
				}
				let wire = connected.value as SspWire;
				const attachExit = yield* Effect.exit(attach(wire, !attached));
				if (Exit.isSuccess(attachExit)) {
					attached = true;
					for (;;) {
						yield* publishLive(wire);
						yield* Deferred.await(wire.closed);
						const next = yield* routeLock.withPermits(1)(link.currentPort());
						if (next === null || next === wire) break;
						wire = next as SspWire;
					}
					yield* SubscriptionRef.set(live, false);
					yield* SubscriptionRef.set(features, []);
				} else yield* wire.close();
				const state = yield* link.recordDisconnect(false);
				if (state.state === "reconnecting") yield* Effect.sleep(Duration.millis(state.delayMs));
			}
		});
		yield* Effect.forkScoped(supervise);

		const subscribeOnce = (channel: string, from: () => string | null) =>
			Stream.callback<SspChannelFrame, TransportError>((queue) =>
				Effect.gen(function* () {
					yield* awaitLive;
					const record = yield* pool.subscribe<null>({
						topic: channel,
						initial: null,
						cursor: from(),
						fold: () => null,
						sink: (frame) =>
							Effect.sync(() => {
								if (frame.kind === "END") {
									Queue.failCauseUnsafe(
										queue,
										Cause.fail(
											new TransportError({
												code: "subscription_ended",
												message: frame.reason ?? "Subscription ended",
												retryable: true,
											}),
										),
									);
									return;
								}
								if (frame.kind === "CONTINUED" || frame.cursor === undefined) return;
								const cursor = Option.getOrUndefined(decodeCursor(JSON.parse(frame.cursor)));
								if (!cursor) return;
								Queue.offerUnsafe(
									queue,
									frame.kind === "SNAP"
										? { kind: "snap", cursor, body: frame.state, reset: frame.stale === true }
										: { kind: "update", cursor, body: frame.delta, reset: false },
								);
							}),
					});
					yield* Effect.addFinalizer(() => record.unsubscribe());
				}),
			);

		const cutoverFailed = (error: SspCutoverError | TransportError) =>
			error instanceof TransportError
				? error
				: new TransportError({
						code: "cutover_failed",
						message: error.message,
						retryable: true,
						hostId: config.hostId,
					});

		const session: SspSession = {
			hostId: config.hostId,
			status: link.status,
			upgrade: (candidates, deadlineMs = 10_000) =>
				routeLock.withPermits(1)(
					Effect.scoped(
						link.upgradeRoute(
							candidates,
							(port) => attach(port as SspWire, false).pipe(Effect.mapError(cutoverFailed)),
							deadlineMs,
						),
					),
				),
			features,
			negotiatedFeatures: () => awaitLive.pipe(Effect.andThen(SubscriptionRef.get(features))),
			subscribe: (channel, options) =>
				Stream.suspend(() => {
					let from = options?.from ? canonicalJson(options.from) : null;
					return subscribeOnce(channel, () => from).pipe(
						Stream.tap((frame) =>
							Effect.sync(() => {
								from = canonicalJson(frame.cursor);
							}),
						),
						Stream.retry(Schedule.spaced(Duration.millis(250))),
					);
				}),
			read: <T = unknown>(
				method: string,
				params?: unknown,
				options?: { readonly signal?: AbortSignal; readonly deadlineMs?: number },
			) => {
				const deadlineMs = options?.deadlineMs ?? 30_000;
				return awaitLive.pipe(
					Effect.andThen(
						pool.read<T>(method, wireJson(params), {
							deadlineMs,
							...(options?.signal !== undefined ? { signal: options.signal } : {}),
						}),
					),
					Effect.timeoutOption(Duration.millis(deadlineMs)),
					Effect.flatMap((result) =>
						Option.isSome(result)
							? Effect.succeed(result.value)
							: Effect.fail(
									new TransportError({
										code: "read_timeout",
										message: `Read ${method} timed out`,
										retryable: true,
										hostId: config.hostId,
									}),
								),
					),
				);
			},
			mutate: <T = unknown>(
				method: string,
				params: unknown,
				requestId: string,
				options?: {
					readonly signal?: AbortSignal;
					readonly timeoutMs?: number;
					readonly deadlineMs?: number;
				},
			) =>
				Effect.gen(function* () {
					const ms = options?.timeoutMs ?? options?.deadlineMs;
					const sig = options?.signal;
					if (sig?.aborted) {
						return yield* Effect.fail(
							new TransportError({
								code: "aborted",
								message: `Mutate ${method} aborted`,
								retryable: true,
								hostId: config.hostId,
							}),
						);
					}
					const runLoop = Effect.gen(function* () {
						for (;;) {
							yield* awaitLive;
							const seen = yield* SubscriptionRef.get(generation);
							const exit = yield* Effect.exit(pool.mutate<T>(method, wireJson(params), requestId));
							if (Exit.isSuccess(exit)) return exit.value;
							if (!reconnectable(Option.getOrUndefined(Exit.findErrorOption(exit))))
								return yield* Effect.failCause(exit.cause);
							// invariant(05-effect-ui-client §2.1 H6): an uncertain mutation is reissued with the same requestId on the next route; the host deduplicates it
							yield* SubscriptionRef.changes(generation).pipe(
								Stream.filter((n) => n > seen),
								Stream.runHead,
							);
						}
					});
					const withSignal = sig
						? Effect.gen(function* () {
								const aborted = yield* Deferred.make<never, TransportError>();
								const onAbort = () => {
									Deferred.doneUnsafe(
										aborted,
										Exit.fail(
											new TransportError({
												code: "aborted",
												message: `Mutate ${method} aborted`,
												retryable: true,
												hostId: config.hostId,
											}),
										),
									);
								};
								sig.addEventListener("abort", onAbort, { once: true });
								if (sig.aborted) onAbort();
								return yield* Effect.raceFirst(runLoop, Deferred.await(aborted)).pipe(
									Effect.ensuring(Effect.sync(() => sig.removeEventListener("abort", onAbort))),
								);
							})
						: runLoop;
					if (ms === undefined) return yield* withSignal;
					const timed = yield* withSignal.pipe(Effect.timeoutOption(Duration.millis(ms)));
					if (Option.isSome(timed)) return timed.value;
					return yield* Effect.fail(
						new TransportError({
							code: "mutate_timeout",
							message: `Mutate ${method} timed out`,
							retryable: true,
							hostId: config.hostId,
						}),
					);
				}),
		};
		return session;
	});
}

interface ThreadEntriesBatch {
	readonly after: number;
	readonly entries: readonly { readonly id: number }[];
	readonly first?: number;
}

const EntriesPage = Schema.Struct({
	entries: Schema.Array(Schema.Unknown),
	more: Schema.Boolean,
	before: Schema.NullOr(Schema.Number),
});
const LiveText = Schema.is(
	Schema.Struct({
		kind: Schema.Literal("runner.update"),
		class: Schema.Literal("live"),
		cursor: Schema.Struct({ head: Schema.Number }),
	}),
);
const PAGE = 64;
const MAX_PAGE = 200;
const entryRow = (row: unknown): row is { readonly id: number; readonly kind?: unknown } =>
	typeof row === "object" && row !== null && Number.isSafeInteger((row as { id?: unknown }).id);

export function followThreadEntries(
	session: SspSession,
	options: {
		readonly thread: string;
		readonly after: number;
		readonly newest?: number;
		readonly idleRereadMs?: number;
	},
): Stream.Stream<ThreadEntriesBatch, TransportError> {
	return Stream.suspend(() => {
		let after = options.after;
		const readPage = (range: Readonly<Record<string, unknown>>) =>
			session
				.read("thread.entries", {
					thread: options.thread,
					conversation: "active",
					bodies: "full",
					...range,
				})
				.pipe(
					Effect.flatMap((raw) =>
						Schema.decodeUnknownEffect(EntriesPage)(raw).pipe(
							Effect.mapError(
								() =>
									new TransportError({
										code: "protocol",
										message: "thread.entries returned an invalid page",
										retryable: false,
									}),
							),
						),
					),
				);
		const readNewest = (newest: number) =>
			Effect.gen(function* () {
				let entries: { readonly id: number; readonly kind?: unknown }[] = [];
				let before: number | undefined;
				for (;;) {
					const page = yield* readPage({
						limit: Math.min(MAX_PAGE, newest + PAGE),
						...(before === undefined ? {} : { before }),
					});
					entries = [...page.entries.filter(entryRow), ...entries];
					after = Math.max(after, entries.at(-1)?.id ?? 0);
					if (!page.more || page.before === null || page.before === before)
						return { after, entries };
					// invariant(BP05-2.3): the page shows the end of a conversation correctly only when it also knows the message that opened the oldest turn it shows.
					if (entries.slice(0, 1 - newest).some((row) => row.kind === "user")) break;
					before = page.before;
				}
				const start = yield* readPage({ after: 0, limit: 1, bodies: "preview" });
				const first = start.entries.find(entryRow)?.id;
				return { after, entries, ...(first === undefined ? {} : { first }) };
			});
		const readAfter: Effect.Effect<ThreadEntriesBatch, TransportError> = Effect.gen(function* () {
			if (after === 0 && options.newest !== undefined) return yield* readNewest(options.newest);
			const entries: { readonly id: number }[] = [];
			for (;;) {
				const page = yield* readPage({ after, limit: PAGE });
				const fresh = page.entries.filter(entryRow).filter((row) => row.id > after);
				if (fresh.length) {
					after = Math.max(...fresh.map((row) => row.id));
					entries.push(...fresh);
				}
				if (page.entries.length < PAGE) return { after, entries };
			}
		});
		const wakes = session.subscribe(`thread:${options.thread}`).pipe(
			Stream.filter(({ body }) => !LiveText(body) || body.cursor.head > after),
			Stream.map((): void => undefined),
		);
		const triggers =
			options.idleRereadMs === undefined
				? wakes
				: Stream.merge(wakes, Stream.tick(Duration.millis(options.idleRereadMs)));
		return triggers.pipe(
			Stream.buffer({ capacity: 1, strategy: "dropping" }),
			Stream.mapEffect(() =>
				readAfter.pipe(
					Effect.retry({
						while: (error) => error.retryable,
						schedule: Schedule.spaced(Duration.millis(250)),
					}),
				),
			),
		);
	});
}

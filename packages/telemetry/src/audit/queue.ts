import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import { attemptBound } from "@hudson/shared/timing";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
	auditClock,
	chainHas,
	closeOnce,
	errorChain,
	hasCode,
	nowIso,
	textEncoder,
	toAuditError,
} from "./common.ts";
import {
	AUDIT_QUEUE_BATCH_SIZE,
	AUDIT_QUEUE_FLUSH_INTERVAL_MS,
	AUDIT_QUEUE_MAX_BYTES,
	AUDIT_QUEUE_MAX_RECORDS,
	AuditError,
	type AuditErrorCode,
	type AuditInput,
	type AuditQueueNotice,
	type AuditQueueOptions,
	type AuditQueueService,
} from "./types.ts";

export class AuditWriteRecovery {
	readonly #bound = attemptBound();
	#failures = 0;
	#capacityFault = false;
	#failedCapacity: bigint | undefined;
	readonly #availableBytes: (() => bigint) | undefined;

	constructor(availableBytes?: () => bigint) {
		this.#availableBytes = availableBytes;
	}

	get exhausted(): boolean {
		return !this.#bound.hasRemaining(this.#failures);
	}

	get canObserve(): boolean {
		return !this.exhausted || (this.#capacityFault && this.#availableBytes !== undefined);
	}

	failed(error: unknown): void {
		this.#failures += 1;
		this.#capacityFault = chainHas(error, hasCode("SQLITE_FULL", "ENOSPC", "EDQUOT"));
		this.#failedCapacity = this.#capacityFault
			? (this.#failedCapacity ?? this.#freeBytes())
			: undefined;
	}

	canAttempt(): boolean {
		if (!this.exhausted) return true;
		if (!this.#capacityFault) return false;
		const current = this.#freeBytes();
		if (
			this.#failedCapacity === undefined ||
			current === undefined ||
			current <= this.#failedCapacity
		) {
			if (current !== undefined) this.#failedCapacity = current;
			return false;
		}
		this.progress();
		return true;
	}

	#freeBytes(): bigint | undefined {
		try {
			const bytes = this.#availableBytes?.();
			return typeof bytes === "bigint" && bytes >= 0n ? bytes : undefined;
		} catch {
			return undefined;
		}
	}

	progress(): void {
		this.#failures = 0;
		this.#capacityFault = false;
		this.#failedCapacity = undefined;
	}
}

function measureQueueItemBytes(item: unknown): number {
	try {
		return Buffer.byteLength(JSON.stringify(item), "utf8");
	} catch {
		return 1024;
	}
}

export function makeAuditQueue<T extends { readonly requestId: string } = AuditInput>(
	options: AuditQueueOptions<T>,
): Effect.Effect<AuditQueueService<T>, never, Scope.Scope> {
	return Effect.gen(function* () {
		const scope = yield* Scope.Scope;
		const { nowMs, sleepMs } = yield* auditClock();
		const maxRecords = options.maxRecords ?? AUDIT_QUEUE_MAX_RECORDS;
		const maxBytes = options.maxBytes ?? AUDIT_QUEUE_MAX_BYTES;
		const batchSize = options.batchSize ?? AUDIT_QUEUE_BATCH_SIZE;
		const flushIntervalMs = options.flushIntervalMs ?? AUDIT_QUEUE_FLUSH_INTERVAL_MS;

		const items = new Map<string, { readonly item: T; readonly bytes: number }>();
		let totalBytes = 0;
		const recovery = new AuditWriteRecovery(
			options.availableBytes ?? options.writer.availableBytes?.bind(options.writer),
		);
		const flushLock = Semaphore.makeUnsafe(1);
		let generation = options.initialReplayWatermark?.generation ?? 0;
		let replayFlag = options.initialReplayWatermark?.replayRequired ?? false;
		let failedFlag = false;
		let lastError: unknown;
		let closed = false;
		let timerFiber: Fiber.Fiber<void, never> | undefined;
		let backgroundFlushFiber: Fiber.Fiber<void, never> | undefined;
		let backgroundFlushRequested = false;
		const pending = (): boolean => items.size > 0 || replayFlag;

		const emitNotice = (kind: AuditQueueNotice["kind"], cause?: unknown): void => {
			try {
				options.notice({
					kind,
					queued: items.size,
					replayRequired: replayFlag,
					...(cause !== undefined ? { cause } : {}),
				});
			} catch {
				// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): notice callback defects must never break queue health transitions.
			}
		};

		const requireReplay = (): void => {
			replayFlag = true;
			generation += 1;
			persistWatermark();
		};

		const persistWatermark = (): void => {
			try {
				options.persistReplayWatermark?.({ replayRequired: replayFlag, generation });
			} catch (error) {
				emitNotice("audit_watermark_persist_failed", error);
			}
		};

		const deleteItem = (requestId: string): void => {
			const entry = items.get(requestId);
			if (!entry) return;
			items.delete(requestId);
			totalBytes = Math.max(0, totalBytes - entry.bytes);
		};

		const cancelTimer: Effect.Effect<void> = Effect.suspend(() => {
			const active = timerFiber;
			timerFiber = undefined;
			return active ? Fiber.interrupt(active) : Effect.void;
		});

		const poisonRejection = (item: T): T => {
			const rawId = typeof item.requestId === "string" ? item.requestId : "unknown";
			const digest = hexEncode(sha256(textEncoder.encode(rawId))).slice(0, 16);
			const prefix = rawId
				.toWellFormed()
				.replace(/[^A-Za-z0-9._:/-]/gu, "_")
				.slice(0, 64);
			return {
				requestId: `poison/${prefix || "record"}/${digest}`,
				record: {
					at: nowIso(nowMs),
					kind: "diagnostics",
					outcome: "failed",
					reason: "invalid_audit_record",
				},
			} as unknown as T;
		};

		const appendCode = (error: unknown): AuditErrorCode | undefined => {
			for (const link of errorChain(error)) if (link instanceof AuditError) return link.code;
			return undefined;
		};

		const appendBatch = (batch: readonly T[]): Effect.Effect<void, unknown> =>
			Effect.suspend(() => options.writer.append(batch)).pipe(
				Effect.asVoid,
				Effect.catch((error) => {
					const code = appendCode(error);
					if ((code !== "invalid_input" && code !== "request_conflict") || batch.length === 0) {
						return Effect.fail(error);
					}
					// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): isolate invalid/poison and conflicting-duplicate audit records individually so one bad draft cannot wedge the queue batch forever.
					return Effect.forEach(
						batch,
						(item) =>
							Effect.suspend(() => options.writer.append([item])).pipe(
								Effect.asVoid,
								Effect.catch((single) => {
									const singleCode = appendCode(single);
									if (singleCode === "request_conflict") return Effect.void;
									if (singleCode !== "invalid_input") return Effect.fail(single);
									const replacement = options.onPoisonRecord
										? options.onPoisonRecord(item, single)
										: poisonRejection(item);
									return replacement === undefined
										? Effect.void
										: Effect.asVoid(Effect.suspend(() => options.writer.append([replacement])));
								}),
							),
						{ discard: true },
					);
				}),
			);

		const armTimer: Effect.Effect<void> = Effect.suspend(() => {
			if (closed || timerFiber !== undefined || !pending() || !recovery.canObserve) {
				return Effect.void;
			}
			const task = Effect.gen(function* () {
				yield* sleepMs(flushIntervalMs);
				timerFiber = undefined;
				if (closed) return;
				if (!recovery.canAttempt()) return yield* armTimer;
				yield* Effect.ignore(flush());
			});
			return Effect.forkIn(task, scope, { startImmediately: false }).pipe(
				Effect.flatMap((fiber) =>
					Effect.sync(() => {
						timerFiber = fiber;
					}),
				),
			);
		});

		const drain = Effect.gen(function* () {
			while (pending()) {
				if (replayFlag) {
					const replayGen = generation;
					// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): stream replay batches one chunk at a time without buffering the full history in memory.
					yield* Stream.runForEach(options.replay, (chunk) =>
						Effect.forEach(
							Array.from({ length: Math.ceil(chunk.length / batchSize) }, (_, index) =>
								chunk.slice(index * batchSize, (index + 1) * batchSize),
							),
							appendBatch,
							{ discard: true },
						),
					);
					if (replayGen === generation) {
						replayFlag = false;
						persistWatermark();
						recovery.progress();
					}
					continue;
				}
				const batch = [...items.values()].slice(0, batchSize);
				yield* appendBatch(batch.map((entry) => entry.item));
				for (const entry of batch) {
					if (items.get(entry.item.requestId) === entry) deleteItem(entry.item.requestId);
				}
				recovery.progress();
			}
			if (failedFlag) {
				failedFlag = false;
				lastError = undefined;
				emitNotice("audit_recovered");
			}
		});

		const flush = (): Effect.Effect<void, AuditError> =>
			flushLock
				.withPermits(1)(
					Effect.gen(function* () {
						// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): check recovery.canAttempt() BEFORE cancelling the recovery timer so ENOSPC free-space observation stays armed.
						if (!recovery.canAttempt()) {
							yield* armTimer;
							return yield* Effect.fail(
								new AuditError({
									code: "storage_failed",
									message:
										lastError instanceof Error
											? lastError.message
											: "Audit queue is latched unwritable",
									cause: lastError,
								}),
							);
						}
						yield* cancelTimer;
						const exit = yield* Effect.exit(drain);
						if (Exit.isSuccess(exit)) return yield* armTimer;
						if (Cause.hasInterruptsOnly(exit.cause)) return yield* Effect.interrupt;
						const error = Cause.squash(exit.cause);
						lastError = error;
						recovery.failed(error);
						if (!failedFlag) {
							failedFlag = true;
							emitNotice("audit_unwritable");
						}
						yield* armTimer;
						return yield* Effect.fail(toAuditError(error, "storage_failed"));
					}),
				)
				.pipe(Effect.onExit((exit) => (Exit.isSuccess(exit) || closed ? Effect.void : armTimer)));

		const triggerBackgroundFlush = (): void => {
			if (closed || failedFlag) return;
			backgroundFlushRequested = true;
			if (backgroundFlushFiber !== undefined) return;
			// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): coalesce all background queue flushes onto one scoped fiber so bursts never spawn concurrent retry storms.
			const loop = Effect.gen(function* () {
				while (!closed && backgroundFlushRequested && !failedFlag) {
					backgroundFlushRequested = false;
					yield* Effect.ignore(flush());
				}
			}).pipe(
				Effect.ensuring(
					Effect.sync(() => {
						backgroundFlushFiber = undefined;
					}),
				),
			);
			backgroundFlushFiber = Effect.runSync(
				Effect.forkIn(loop, scope, { startImmediately: false }),
			);
		};

		const offer = (inputs: readonly T[]): void => {
			if (closed) throw new AuditError({ code: "closed", message: "Audit queue is closed" });
			for (const input of inputs) {
				if (items.has(input.requestId)) continue;
				const cloned = structuredClone(input);
				const entryBytes = measureQueueItemBytes(cloned);
				// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): drop a single record exceeding maxBytes before evicting healthy queued records, and persist the replay watermark BEFORE any eviction.
				if (entryBytes > maxBytes) {
					requireReplay();
					continue;
				}
				const overfull = (): boolean =>
					items.size > 0 && (items.size >= maxRecords || totalBytes + entryBytes > maxBytes);
				if (overfull()) {
					requireReplay();
					while (overfull()) {
						const oldest = items.keys().next();
						if (oldest.done) break;
						deleteItem(oldest.value);
					}
				}
				items.set(cloned.requestId, { item: cloned, bytes: entryBytes });
				totalBytes += entryBytes;
			}
			if (items.size >= batchSize && !failedFlag) {
				triggerBackgroundFlush();
			} else if (backgroundFlushFiber === undefined) {
				Effect.runSync(armTimer);
			}
		};

		const recover = (): Effect.Effect<void, AuditError> =>
			Effect.suspend(() => {
				recovery.progress();
				requireReplay();
				return flush();
			});

		const close = closeOnce(
			Effect.gen(function* () {
				closed = true;
				yield* cancelTimer;
				if (backgroundFlushFiber) yield* Fiber.await(backgroundFlushFiber);
				if (pending()) yield* flush();
				if (pending()) {
					return yield* Effect.fail(
						new AuditError({
							code: "storage_failed",
							message: `Audit queue closed with ${items.size} undrained record(s)`,
						}),
					);
				}
			}),
		);

		yield* Scope.addFinalizer(scope, Effect.ignore(close()));
		if (replayFlag) yield* armTimer;

		return {
			offer,
			flush,
			recover,
			queued: () => items.size,
			queuedBytes: () => totalBytes,
			replayRequired: () => replayFlag,
			replayGeneration: () => generation,
			unwritable: () => failedFlag,
			close,
		};
	});
}

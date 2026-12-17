import { lstatSync } from "node:fs";
import { join } from "node:path";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
	FenceSupersededError,
	IsolatedReaderError,
	type PlacementState,
	type StorageFailure,
	StoreError,
} from "../errors.ts";
import { assertPrivateDirectorySync, ensurePrivateDirectorySync } from "../fs.ts";
import { type AcquiredThreadLock, acquireThreadLock } from "../lock.ts";
import { makeIsolatedReaderService } from "../reader-child.ts";
import { migrateThreadExecutiveSchema } from "../schema-executive.ts";
import { initializeThreadDatabaseV1, verifySchemaReadable } from "../schema-v1.ts";
import { openSqliteDatabase, type SqliteConnection, type SqliteReadSyncTx } from "../sqlite.ts";
import { applySingleOp } from "./ops.ts";
import { type BatchMutableState, LogicalRefusalSignal } from "./ops-common.ts";
import {
	assertInitPlacementFenceSync,
	hasNonEmptyHotJournalSync,
	probeExistingThreadDbReadOnlySync,
	recoverHotJournalWithoutModeChangeSync,
	wrapStorageFailure,
} from "./preflight.ts";
import { makeThreadReadTx } from "./read-tx.ts";
import {
	type AppliedBatch,
	type AppliedOpOutcome,
	DEFAULT_DIRTY_PREFLIGHT_TIMEOUT_MS,
	type JournalCommitEvent,
	type JournalOp,
	type OpenThreadJournalOptions,
	type RefusalReason,
	ThreadJournal,
	type ThreadJournalService,
	type ThreadMetaRow,
	type ThreadPreflightStatus,
} from "./types.ts";

export function openThreadJournal(
	options: OpenThreadJournalOptions,
): Effect.Effect<ThreadJournalService, StorageFailure, Scope.Scope> {
	return Effect.suspend(() => {
		let acquiredLock: AcquiredThreadLock | undefined;
		let acquiredConnection: SqliteConnection | undefined;

		return Effect.gen(function* () {
			const clock = yield* Clock.Clock;
			const profile = options.profile ?? "safe";
			const shouldCreate = options.create ?? options.init !== undefined;
			const allowedPlacementStates: readonly PlacementState[] = options.allowedPlacementStates ?? [
				"active",
				"quiescing",
			];
			const dirtyPreflightTimeoutMs =
				options.dirtyPreflightTimeoutMs ?? DEFAULT_DIRTY_PREFLIGHT_TIMEOUT_MS;

			const dirIdentity = yield* Effect.try({
				try: () =>
					shouldCreate
						? ensurePrivateDirectorySync(options.directory, { recursive: true })
						: assertPrivateDirectorySync(options.directory),
				catch: (error) =>
					wrapStorageFailure(
						error,
						`Invalid thread directory ${options.directory}`,
						"directory_invalid",
					),
			});

			const dbPath = join(dirIdentity.canonicalPath, "thread.sqlite");
			if (!shouldCreate) {
				const existingDbStat = lstatSync(dbPath, { throwIfNoEntry: false });
				if (!existingDbStat) {
					return yield* Effect.fail(
						new StoreError({
							code: "missing_thread_db",
							message: `Thread database does not exist at ${dbPath}`,
						}),
					);
				}
			}

			const lock = yield* acquireThreadLock(dirIdentity.canonicalPath, options.runner);
			acquiredLock = lock;

			const existingDbBeforeOpen = lstatSync(dbPath, { throwIfNoEntry: false }) !== undefined;
			let priorCleanClose = true;
			let preflightStatus: ThreadPreflightStatus = "clean";

			if (!existingDbBeforeOpen && options.init) {
				yield* Effect.try({
					try: () => assertInitPlacementFenceSync(options, allowedPlacementStates),
					catch: (error) =>
						wrapStorageFailure(
							error,
							`Init placement fence check failed for ${dbPath}`,
							"init_fence_failed",
						),
				});
			}

			if (existingDbBeforeOpen) {
				// invariant(01-effect-v4-core-layers-protocol-store §Store): verify host ownership, placement epoch/state, schema readability, and clean_close read-only before any writable open so refused opens never convert journal mode, create -wal/-shm sidecars, or alter staged DB bytes.
				const probe = yield* Effect.try({
					try: () => probeExistingThreadDbReadOnlySync(dbPath, options, allowedPlacementStates),
					catch: (error) =>
						wrapStorageFailure(
							error,
							`Read-only preflight probe failed for ${dbPath}`,
							"read_only_probe_failed",
						),
				});
				if (probe.kind === "empty") {
					if (!options.init) {
						return yield* Effect.fail(
							new StoreError({
								code: "uninitialized_thread_db",
								message: `Thread database at ${dbPath} is empty and no init metadata was provided`,
							}),
						);
					}
					yield* Effect.try({
						try: () => assertInitPlacementFenceSync(options, allowedPlacementStates),
						catch: (error) =>
							wrapStorageFailure(
								error,
								`Init placement fence check failed for ${dbPath}`,
								"init_fence_failed",
							),
					});
				}
				if (probe.kind === "ok" || probe.kind === "defer_to_open") {
					priorCleanClose = probe.cleanClose;
				}
				if (
					!priorCleanClose &&
					(hasNonEmptyHotJournalSync(dbPath) ||
						lstatSync(`${dbPath}-journal`, { throwIfNoEntry: false }) !== undefined)
				) {
					// invariant(01-effect-v4-core-layers-protocol-store §Store): roll back any hot -journal (including during WAL/DELETE journal-mode transitions) under thread.lock without changing journal_mode, re-check the thread fence immediately, and close before running isolated quick_check.
					yield* Effect.try({
						try: () =>
							recoverHotJournalWithoutModeChangeSync(dbPath, options, allowedPlacementStates),
						catch: (error) =>
							wrapStorageFailure(
								error,
								`Hot-journal recovery failed for ${dbPath}`,
								"hot_journal_recovery_failed",
							),
					});
				}
				if (!priorCleanClose && !options.skipDirtyPreflight) {
					// invariant(01-effect-v4-core-layers-protocol-store §Store): run bounded isolated separate-PID quick_check preflight on a dirty open before acquiring a writable handle; a bounded timeout defers verification instead of blocking open.
					const reader = options.reader ?? makeIsolatedReaderService();
					const checkOutcome = yield* Effect.result(
						reader.quickCheck({
							databasePath: dbPath,
							timeoutMs: dirtyPreflightTimeoutMs,
						}),
					);
					if (checkOutcome._tag === "Failure") {
						if (checkOutcome.failure.code === "timeout") {
							preflightStatus = "deferred";
						} else {
							return yield* Effect.fail(checkOutcome.failure);
						}
					} else {
						const check = checkOutcome.success;
						if (check.kind === "damaged") {
							return yield* Effect.fail(
								new IsolatedReaderError({
									operation: "quick_check",
									code: "damaged",
									message: `Dirty thread database failed isolated quick_check (${check.code}): ${dbPath}`,
								}),
							);
						}
						if (check.kind === "unavailable") {
							return yield* Effect.fail(
								new IsolatedReaderError({
									operation: "quick_check",
									code: "unavailable",
									message: `Dirty thread database preflight unavailable (${check.code}): ${dbPath}`,
								}),
							);
						}
						preflightStatus = "verified";
					}
				}
			}

			const connection = yield* openSqliteDatabase(dbPath, profile, { create: shouldCreate });
			acquiredConnection = connection;

			const isEmptyDb = yield* connection.readQueryOnly(
				(tx) =>
					tx.get<{ name: string }>("SELECT name FROM main.sqlite_schema LIMIT 1") === undefined,
			);

			if (isEmptyDb) {
				if (!options.init) {
					return yield* Effect.fail(
						new StoreError({
							code: "uninitialized_thread_db",
							message: `Thread database at ${dbPath} is empty and no init metadata was provided`,
						}),
					);
				}
				const initMeta = options.init;
				yield* Effect.try({
					try: () => {
						initializeThreadDatabaseV1(connection.rawDatabase, initMeta);
					},
					catch: (error) =>
						wrapStorageFailure(
							error,
							`Failed to initialize thread database at ${dbPath}`,
							"init_failed",
						),
				});
			}

			yield* Effect.try({
				try: () =>
					verifySchemaReadable(connection.rawDatabase, {
						...(options.supportedCapabilities !== undefined
							? { supportedCapabilities: options.supportedCapabilities }
							: {}),
					}),
				catch: (error) =>
					wrapStorageFailure(
						error,
						`Schema verification failed for ${dbPath}`,
						"schema_verification_failed",
					),
			});

			const openState = yield* connection.writeImmediate(
				(tx) => {
					const meta = tx.get<ThreadMetaRow>("SELECT * FROM thread_meta WHERE singleton = 1");
					if (!meta) {
						throw new StoreError({
							code: "missing_thread_meta",
							message: `Thread database at ${dbPath} is missing thread_meta singleton`,
						});
					}
					if (options.init && meta.thread_id !== options.init.threadId) {
						throw new StoreError({
							code: "thread_id_mismatch",
							message: `Thread database thread_id "${meta.thread_id}" does not match requested "${options.init.threadId}"`,
						});
					}
					const expectedPlacement = options.expectedPlacementEpoch ?? meta.placement_epoch;
					if (
						meta.host_id !== options.runner.hostId ||
						meta.placement_epoch !== expectedPlacement ||
						!allowedPlacementStates.includes(meta.placement_state)
					) {
						throw new FenceSupersededError({
							message: `Cannot open thread ${meta.thread_id} on host ${options.runner.hostId}: placement (${meta.host_id}, ${meta.placement_epoch}, ${meta.placement_state}) does not match expected (${options.runner.hostId}, ${expectedPlacement}, ${allowedPlacementStates.join("|")})`,
							expectedWriterEpoch: meta.writer_epoch,
							actualWriterEpoch: meta.writer_epoch,
							expectedPlacementEpoch: expectedPlacement,
							actualPlacementEpoch: meta.placement_epoch,
							placementState: meta.placement_state,
						});
					}

					migrateThreadExecutiveSchema(tx);
					const wasCleanClose = meta.clean_close === 1;
					const nextWriterEpoch = options.reservedWriterEpoch ?? meta.writer_epoch + 1;
					if (!Number.isSafeInteger(nextWriterEpoch) || nextWriterEpoch <= meta.writer_epoch)
						throw new StoreError({
							code: "stale_writer_reservation",
							message: "Writer reservation has already been superseded.",
						});
					const nextOpenCount = meta.open_count + 1;
					const nowMs = clock.currentTimeMillisUnsafe();
					tx.run(
						`UPDATE thread_meta SET
							writer_epoch = ?,
							open_count = ?,
							clean_close = 0,
							updated_ms = ?
						WHERE singleton = 1`,
						nextWriterEpoch,
						nextOpenCount,
						nowMs,
					);
					return {
						threadId: meta.thread_id,
						writerEpoch: nextWriterEpoch,
						placementEpoch: meta.placement_epoch,
						placementState: meta.placement_state,
						hostId: meta.host_id,
						batchSeq: meta.next_commit_seq - 1,
						wasCleanClose: wasCleanClose && priorCleanClose,
					};
				},
				{ skipDefaultFence: true },
			);

			const writerSemaphore = yield* Semaphore.make(1);
			const pubsub = yield* PubSub.unbounded<JournalCommitEvent>();

			const expectedWriterEpoch = openState.writerEpoch;
			let expectedPlacementEpoch = openState.placementEpoch;
			let expectedPlacementState: PlacementState = openState.placementState;
			let currentBatchSeqValue = openState.batchSeq;
			let cleanlyFinished = false;
			let discarded = false;

			const verifyFenceInsideTx = (
				tx: SqliteReadSyncTx,
				fenceOptions?: { readonly allowOwnTerminalForFinish?: boolean },
			): ThreadMetaRow => {
				const meta = tx.get<ThreadMetaRow>("SELECT * FROM thread_meta WHERE singleton = 1");
				if (!meta) {
					throw new StoreError({
						code: "missing_thread_meta",
						message: "thread_meta singleton missing during fenced check",
					});
				}
				const stateMatchesOwn = meta.placement_state === expectedPlacementState;
				const statePermitted = fenceOptions?.allowOwnTerminalForFinish
					? stateMatchesOwn &&
						(allowedPlacementStates.includes(meta.placement_state) ||
							meta.placement_state === "migrating" ||
							meta.placement_state === "released" ||
							meta.placement_state === "forked")
					: stateMatchesOwn &&
						meta.placement_state !== "released" &&
						(allowedPlacementStates.includes(meta.placement_state) ||
							meta.placement_state === "migrating");
				// invariant(03-hudson-durable-engine-effect-v4-architecture §3.1): verify host_id, writer_epoch, placement_epoch, and own placement_state inside BEGIN IMMEDIATE before applying any journal write.
				if (
					meta.host_id !== openState.hostId ||
					meta.writer_epoch !== expectedWriterEpoch ||
					meta.placement_epoch !== expectedPlacementEpoch ||
					!statePermitted
				) {
					throw new FenceSupersededError({
						message: `Thread ${meta.thread_id} writer fence superseded (expected host=${openState.hostId}/writer=${expectedWriterEpoch}/placement=${expectedPlacementEpoch}/state=${expectedPlacementState}, actual host=${meta.host_id}/writer=${meta.writer_epoch}/placement=${meta.placement_epoch}/state=${meta.placement_state})`,
						expectedWriterEpoch,
						actualWriterEpoch: meta.writer_epoch,
						expectedPlacementEpoch,
						actualPlacementEpoch: meta.placement_epoch,
						placementState: meta.placement_state,
					});
				}
				return meta;
			};

			const read: ThreadJournalService["read"] = (fn) =>
				connection.readQueryOnly((readTx) => fn(makeThreadReadTx(readTx)));

			const commitBatch: ThreadJournalService["commitBatch"] = <A>(
				ops: ReadonlyArray<JournalOp>,
				projectResult: (applied: AppliedBatch) => A,
			) =>
				writerSemaphore.withPermit(
					// invariant(03-hudson-durable-engine-effect-v4-architecture §3.1): once admitted at the writer semaphore, mask interruption across BEGIN IMMEDIATE, COMMIT, in-memory state/epoch update, receipt recording, and PubSub publication so commit and watermark never diverge.
					Effect.uninterruptible(
						Effect.gen(function* () {
							if (cleanlyFinished || discarded) {
								return yield* Effect.fail(
									new StoreError({
										code: "journal_closed",
										message: `ThreadJournal for ${openState.threadId} is closed`,
									}),
								);
							}

							const nowMs = clock.currentTimeMillisUnsafe();

							type InternalOutcome =
								| {
										readonly kind: "committed";
										readonly batchSeq: number;
										readonly acceptedCount: number;
										readonly value: A;
										readonly outcomes: readonly AppliedOpOutcome[];
										readonly conversationIds: readonly number[];
										readonly threadWide: boolean;
										readonly nextPlacementEpoch: number;
										readonly nextPlacementState: PlacementState;
								  }
								| {
										readonly kind: "partial_committed";
										readonly batchSeq: number;
										readonly acceptedCount: number;
										readonly refusedIndex: number;
										readonly reason: RefusalReason;
										readonly outcomes: readonly AppliedOpOutcome[];
										readonly conversationIds: readonly number[];
										readonly threadWide: boolean;
										readonly nextPlacementEpoch: number;
										readonly nextPlacementState: PlacementState;
								  }
								| {
										readonly kind: "partial_empty";
										readonly batchSeq: number;
										readonly refusedIndex: number;
										readonly reason: RefusalReason;
								  };

							const txOutcome = yield* connection.writeImmediate<InternalOutcome>(
								(tx) => {
									const meta = verifyFenceInsideTx(tx);
									const state: BatchMutableState = {
										nextRecordId: meta.next_record_id,
										currentSeq: meta.next_commit_seq,
										maxUsedSeq: meta.next_commit_seq - 1,
										writerEpoch: meta.writer_epoch,
										placementEpoch: meta.placement_epoch,
										placementState: meta.placement_state,
										hostId: meta.host_id,
										touchedConversations: new Set<number>(),
										threadWide: false,
									};

									const outcomes: AppliedOpOutcome[] = [];
									let refusal:
										| { readonly index: number; readonly reason: RefusalReason }
										| undefined;

									for (let i = 0; i < ops.length; i++) {
										const op = ops[i];
										if (!op) continue;
										if (state.placementState === "released") {
											refusal = {
												index: i,
												reason: {
													code: "invalid_op",
													message:
														"Cannot execute further operations in the same batch after releasing placement",
												},
											};
											break;
										}
										const prevNextRecordId = state.nextRecordId;
										const prevCurrentSeq = state.currentSeq;
										const prevMaxUsedSeq = state.maxUsedSeq;
										const prevPlacementEpoch = state.placementEpoch;
										const prevPlacementState = state.placementState;
										const prevThreadWide = state.threadWide;
										const prevTouched = new Set(state.touchedConversations);

										tx.exec("SAVEPOINT hudson_journal_op");
										try {
											const applied = applySingleOp(tx, op, state, nowMs);
											tx.exec("RELEASE SAVEPOINT hudson_journal_op");
											outcomes.push(applied);
										} catch (error) {
											if (error instanceof LogicalRefusalSignal) {
												// invariant(03-hudson-durable-engine-effect-v4-architecture §3.1): roll back only the refused op savepoint so any accepted prefix commits cleanly as PartialPrefix.
												tx.exec("ROLLBACK TO SAVEPOINT hudson_journal_op");
												tx.exec("RELEASE SAVEPOINT hudson_journal_op");
												state.nextRecordId = prevNextRecordId;
												state.currentSeq = prevCurrentSeq;
												state.maxUsedSeq = prevMaxUsedSeq;
												state.placementEpoch = prevPlacementEpoch;
												state.placementState = prevPlacementState;
												state.threadWide = prevThreadWide;
												state.touchedConversations.clear();
												for (const id of prevTouched) state.touchedConversations.add(id);
												refusal = { index: i, reason: error.reason };
												break;
											}
											throw error;
										}
									}

									if (refusal !== undefined && outcomes.length === 0) {
										return {
											kind: "partial_empty",
											batchSeq: meta.next_commit_seq - 1,
											refusedIndex: refusal.index,
											reason: refusal.reason,
										};
									}

									const committedSeq =
										outcomes.length > 0
											? Math.max(meta.next_commit_seq, state.maxUsedSeq)
											: meta.next_commit_seq - 1;
									const nextCommitSeq =
										outcomes.length > 0 ? committedSeq + 1 : meta.next_commit_seq;

									if (outcomes.length > 0) {
										tx.run(
											`UPDATE thread_meta SET
												next_record_id = ?,
												next_commit_seq = ?,
												updated_ms = ?
											WHERE singleton = 1`,
											state.nextRecordId,
											nextCommitSeq,
											nowMs,
										);
									}

									const conversationIds = Array.from(state.touchedConversations);
									if (refusal !== undefined) {
										return {
											kind: "partial_committed",
											batchSeq: committedSeq,
											acceptedCount: outcomes.length,
											refusedIndex: refusal.index,
											reason: refusal.reason,
											outcomes,
											conversationIds,
											threadWide: state.threadWide,
											nextPlacementEpoch: state.placementEpoch,
											nextPlacementState: state.placementState,
										};
									}

									const readView = makeThreadReadTx(tx);
									const value = projectResult({
										batchSeq: committedSeq,
										outcomes,
										conversationIds,
										read: readView,
									});

									return {
										kind: "committed",
										batchSeq: committedSeq,
										acceptedCount: outcomes.length,
										value,
										outcomes,
										conversationIds,
										threadWide: state.threadWide,
										nextPlacementEpoch: state.placementEpoch,
										nextPlacementState: state.placementState,
									};
								},
								{ skipDefaultFence: true },
							);

							if (txOutcome.kind === "partial_empty") {
								return {
									_tag: "PartialPrefix",
									batchSeq: txOutcome.batchSeq,
									acceptedCount: 0,
									refusedIndex: txOutcome.refusedIndex,
									reason: txOutcome.reason,
								};
							}

							if (txOutcome.acceptedCount > 0) {
								currentBatchSeqValue = txOutcome.batchSeq;
								expectedPlacementEpoch = txOutcome.nextPlacementEpoch;
								expectedPlacementState = txOutcome.nextPlacementState;
								yield* PubSub.publish(pubsub, {
									threadId: openState.threadId,
									batchSeq: txOutcome.batchSeq,
									writerEpoch: expectedWriterEpoch,
									placementEpoch: expectedPlacementEpoch,
									acceptedCount: txOutcome.acceptedCount,
									conversationIds: txOutcome.conversationIds,
									threadWide: txOutcome.threadWide,
									committedMs: nowMs,
									outcomes: txOutcome.outcomes,
								});
							}

							if (txOutcome.kind === "partial_committed") {
								return {
									_tag: "PartialPrefix",
									batchSeq: txOutcome.batchSeq,
									acceptedCount: txOutcome.acceptedCount,
									refusedIndex: txOutcome.refusedIndex,
									reason: txOutcome.reason,
								};
							}

							return {
								_tag: "Committed",
								batchSeq: txOutcome.batchSeq,
								acceptedCount: txOutcome.acceptedCount,
								value: txOutcome.value,
							};
						}),
					),
				);

			const subscribe: ThreadJournalService["subscribe"] = (conversationId) => {
				const base = Stream.fromPubSub(pubsub);
				if (conversationId === undefined) return base;
				const targetId = Number(conversationId);
				return base.pipe(
					Stream.filter((event) => event.threadWide || event.conversationIds.includes(targetId)),
				);
			};

			const checkpointBeforeEffect: ThreadJournalService["checkpointBeforeEffect"] =
				writerSemaphore.withPermit(
					Effect.gen(function* () {
						if (cleanlyFinished || discarded) {
							return yield* Effect.fail(
								new StoreError({
									code: "journal_closed",
									message: `ThreadJournal for ${openState.threadId} is closed`,
								}),
							);
						}
						return yield* connection.checkpointBeforeEffect({
							checkFence: (tx) => {
								verifyFenceInsideTx(tx);
							},
						});
					}),
				);

			const finish: ThreadJournalService["finish"] = writerSemaphore.withPermit(
				Effect.uninterruptible(
					Effect.gen(function* () {
						if (cleanlyFinished) return;
						if (discarded) {
							return yield* Effect.fail(
								new StoreError({
									code: "journal_closed",
									message: `ThreadJournal for ${openState.threadId} was already discarded`,
								}),
							);
						}
						const nowMs = clock.currentTimeMillisUnsafe();
						yield* connection.writeImmediate(
							(tx) => {
								verifyFenceInsideTx(tx, { allowOwnTerminalForFinish: true });
								tx.run(
									"UPDATE thread_meta SET clean_close = 1, updated_ms = ? WHERE singleton = 1",
									nowMs,
								);
							},
							{ skipDefaultFence: true },
						);

						const closeExit = yield* Effect.exit(connection.close);
						if (Exit.isFailure(closeExit)) {
							// invariant(01-effect-v4-core-layers-protocol-store §Store): withhold clean_close certification and reset clean_close=0 whenever TRUNCATE checkpoint or close fails, surfacing any reset failure instead of ignoring it.
							if (!connection.isClosed()) {
								const resetExit = yield* Effect.exit(
									connection.writeImmediate(
										(tx) => {
											tx.run(
												"UPDATE thread_meta SET clean_close = 0, updated_ms = ? WHERE singleton = 1",
												clock.currentTimeMillisUnsafe(),
											);
										},
										{ skipDefaultFence: true },
									),
								);
								if (Exit.isFailure(resetExit)) {
									return yield* Effect.fail(
										new StoreError({
											code: "clean_close_reset_failed",
											message: `Clean close failed for ${openState.threadId} and resetting clean_close=0 also failed`,
											cause: {
												closeCause: closeExit.cause,
												resetCause: resetExit.cause,
											},
										}),
									);
								}
							} else {
								yield* lock.release;
							}
							return yield* Effect.failCause(closeExit.cause);
						}

						cleanlyFinished = true;
						yield* PubSub.shutdown(pubsub);
						yield* lock.release;
					}),
				),
			);

			const discard: ThreadJournalService["discard"] = Effect.uninterruptible(
				Effect.gen(function* () {
					if (cleanlyFinished || discarded) return;
					discarded = true;
					yield* PubSub.shutdown(pubsub);
					yield* connection.discard;
					yield* lock.release;
				}),
			);

			yield* Scope.addFinalizer(yield* Scope.Scope, discard);

			const resolvedPreflightStatus: ThreadPreflightStatus =
				options.skipDirtyPreflight && !openState.wasCleanClose ? "deferred" : preflightStatus;

			return {
				threadId: openState.threadId,
				writerEpoch: expectedWriterEpoch,
				placementEpoch: () => expectedPlacementEpoch,
				placementState: () => expectedPlacementState,
				wasCleanClose: openState.wasCleanClose,
				preflightStatus: resolvedPreflightStatus,
				connection,
				read,
				commitBatch,
				subscribe,
				checkpointBeforeEffect,
				finish,
				discard,
				currentBatchSeq: Effect.sync(() => currentBatchSeqValue),
			};
		}).pipe(
			// invariant(01-effect-v4-core-layers-protocol-store §Store): release SQLite connection and thread.lock immediately if openThreadJournal fails partway through so retries in the same Scope do not hit LockHeldError.
			Effect.onExit((exit) =>
				Exit.isFailure(exit)
					? Effect.uninterruptible(
							Effect.gen(function* () {
								if (acquiredConnection) {
									yield* acquiredConnection.discard;
								}
								if (acquiredLock) {
									yield* acquiredLock.release;
								}
							}),
						)
					: Effect.void,
			),
		);
	});
}

export function makeThreadJournalLayer(
	options: OpenThreadJournalOptions,
): Layer.Layer<ThreadJournal, StorageFailure> {
	return Layer.effect(ThreadJournal, openThreadJournal(options));
}

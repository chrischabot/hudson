import { lstatSync } from "node:fs";
import { base64UrlEncode, hexEncode } from "@hudson/protocol/crypto";
import type { SqlTransaction, SqlValue } from "@hudson/shared/sql";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";
import type { Redactor } from "../redact.ts";
import {
	ACTION_ENTRY_SQL,
	attempt,
	BY_REQUEST_SQL,
	chainHas,
	closeOnce,
	FIRST_SQL,
	hasCode,
	invalidRange,
	type ResolvedAuditRequestId,
	resolveAuditRequestId,
	stored,
} from "./common.ts";
import { explainAuditRecord, safeAuditDraft } from "./draft.ts";
import { openAndRecover, requireVerifiedChain } from "./ledger-recovery.ts";
import {
	armCheckpoint,
	cancelCheckpointTimer,
	completePendingSealIfAny,
	loadSegmentBounds,
	removePurgedPrefixSync,
	sealInternal,
} from "./ledger-seal.ts";
import {
	closeActiveDb,
	createAuditLedgerRuntime,
	emitCommitted,
	insertPurgeTx,
	insertRowTx,
	openActiveDb,
	purgeDraft,
	quarantineDamaged,
	readHeadTx,
	readLive,
	requireActiveConn,
	setCheckpointHealth,
	signTipTx,
	withRotationLock,
	writeLive,
} from "./ledger-state.ts";
import {
	eligiblePrefix,
	inspectPurgeAnchorSync,
	newestPurgeCandidateSync,
	type PurgeCandidate,
	purgeBoundary,
	purgeCandidate,
	purgeDate,
	verifyPurgeSignature,
	writePurgeAnchorSync,
} from "./purge.ts";
import { listSegments, readDb, type SyncReadDb, segmentMayHold } from "./sqlite.ts";
import {
	AUDIT_CHECKPOINT_EVERY,
	AUDIT_QUERY_MAX_LIMIT,
	type AuditAfter,
	type AuditDraft,
	AuditError,
	type AuditFilter,
	type AuditInput,
	AuditLedger,
	type AuditLedgerOptions,
	type AuditLedgerService,
	type AuditPurgeResult,
	type AuditQueryResult,
	type AuditReceipt,
	type AuditRecord,
	type SignedAuditCheckpoint,
} from "./types.ts";
import { verifyAuditChain } from "./verify.ts";

interface DedupMatch {
	readonly seq: number;
	readonly matchedBy: "request_id" | "action_entry";
	readonly recordJson?: string;
}

function identitySync(
	db: SyncReadDb,
	lookupIds: readonly [string, string],
	draft: AuditDraft,
): DedupMatch | undefined {
	const byReq = db.get<{ seq: number; record: string }>(BY_REQUEST_SQL, lookupIds[0], lookupIds[1]);
	if (byReq !== undefined) {
		return { seq: byReq.seq, matchedBy: "request_id", recordJson: byReq.record };
	}
	if (draft.kind === "action" && draft.thread !== undefined && draft.entry !== undefined) {
		const byAction = db.get<{ seq: number }>(ACTION_ENTRY_SQL, draft.thread, draft.entry);
		if (byAction !== undefined) return { seq: byAction.seq, matchedBy: "action_entry" };
	}
	return undefined;
}

function identityTx(
	tx: SqlTransaction,
	lookupIds: readonly [string, string],
	draft: AuditDraft,
): Effect.Effect<DedupMatch | undefined, AuditError> {
	return Effect.gen(function* () {
		const byReq = yield* stored(
			tx.get<{ seq: number; record: string }>(BY_REQUEST_SQL, ...lookupIds),
		);
		if (Option.isSome(byReq)) {
			return { seq: byReq.value.seq, matchedBy: "request_id", recordJson: byReq.value.record };
		}
		if (draft.kind !== "action" || draft.thread === undefined || draft.entry === undefined) {
			return undefined;
		}
		const byAction = yield* stored(
			tx.get<{ seq: number }>(ACTION_ENTRY_SQL, draft.thread, draft.entry),
		);
		return Option.isSome(byAction)
			? { seq: byAction.value.seq, matchedBy: "action_entry" }
			: undefined;
	});
}

function hasStructuralRequestConflict(match: DedupMatch, draft: AuditDraft): boolean {
	if (match.matchedBy !== "request_id" || match.recordJson === undefined) return false;
	let existing: AuditRecord;
	try {
		existing = JSON.parse(match.recordJson) as AuditRecord;
	} catch {
		return false;
	}
	// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): compare only immutable structural identity fields on requestId replay, ignoring redaction-sensitive prose and observation timestamps (at / update.observedAt) so later secret registration or reboot replay never causes false conflicts.
	return (
		existing.kind !== draft.kind ||
		existing.thread !== draft.thread ||
		existing.project !== draft.project ||
		existing.entry !== draft.entry ||
		existing.action?.class !== draft.action?.class ||
		existing.action?.tool !== draft.action?.tool ||
		existing.action?.principal !== draft.action?.principal ||
		existing.update?.id !== draft.update?.id ||
		existing.update?.outcome !== draft.update?.outcome ||
		existing.update?.fromVersion !== draft.update?.fromVersion ||
		existing.update?.targetVersion !== draft.update?.targetVersion
	);
}

function buildSelectClause(
	filter: AuditFilter,
	sinceMs: number | undefined,
	limit: number,
): { readonly sql: string; readonly args: readonly SqlValue[] } {
	const clauses: string[] = ["seq >= ?"];
	const args: SqlValue[] = [filter.fromSeq ?? 1];
	for (const col of ["thread", "agent", "project", "kind"] as const) {
		const value = filter[col];
		if (value !== undefined) {
			clauses.push(`${col} = ?`);
			args.push(value);
		}
	}
	if (filter.rewindWindow !== undefined) {
		const { conversation, first, last } = filter.rewindWindow;
		clauses.push(
			"conversation = ?",
			"entry_id NOT GLOB '*[^0-9]*'",
			"length(entry_id) > 0",
			"CAST(entry_id AS INTEGER) BETWEEN ? AND ?",
			"json_extract(record, '$.action.class') IN ('C1','C2','D','E','F')",
			"json_extract(record, '$.outcome') IN ('done','unknown')",
		);
		args.push(String(conversation), first, last);
	}
	if (filter.rule !== undefined) {
		clauses.push("json_extract(record, '$.rule') = ?");
		args.push(filter.rule);
	}
	if (sinceMs !== undefined) {
		clauses.push("julianday(at) >= julianday(?)");
		args.push(new Date(sinceMs).toISOString());
	}
	args.push(limit);
	return {
		sql: `SELECT record FROM audit_records WHERE ${clauses.join(" AND ")} ORDER BY seq LIMIT ?`,
		args,
	};
}

const parseNumericEntryId = (entry: string | undefined): bigint | undefined =>
	entry && /^\d+$/u.test(entry) ? BigInt(entry) : undefined;

const isDeferrableSealError = (error: AuditError): boolean =>
	error.code === "locked" ||
	(error.code === "storage_failed" &&
		chainHas(
			error,
			(link) =>
				hasCode("SQLITE_BUSY", "SQLITE_LOCKED")(link) ||
				(link instanceof Error &&
					/database is locked|database table is locked|non-empty WAL|checkpoint/iu.test(
						link.message,
					)),
		));

interface PreparedInput {
	readonly input: AuditInput;
	readonly resolvedId: ResolvedAuditRequestId;
	readonly draft: AuditDraft;
}

export function makeAuditLedger(
	options: AuditLedgerOptions,
): Effect.Effect<AuditLedgerService, AuditError, Scope.Scope | Redactor> {
	return Effect.gen(function* () {
		const runtime = yield* createAuditLedgerRuntime(options);
		yield* openAndRecover(runtime).pipe(
			Effect.onError(() => Effect.ignore(closeActiveDb(runtime, false))),
		);
		yield* armCheckpoint(runtime);

		const runSerialized = <A>(
			work: () => Effect.Effect<A, AuditError>,
			reopen = true,
		): Effect.Effect<A, AuditError> => {
			const closedError = Effect.fail(
				new AuditError({ code: "closed", message: "Audit writer is closed" }),
			);
			return Effect.suspend(() =>
				runtime.closed
					? closedError
					: runtime.serialLock.withPermits(1)(
							Effect.suspend(() =>
								runtime.closed
									? closedError
									: reopen && !runtime.activeConn
										? Effect.andThen(openAndRecover(runtime), Effect.suspend(work))
										: work(),
							),
						),
			);
		};

		const findArchived = (
			prepared: readonly PreparedInput[],
		): Effect.Effect<Map<AuditInput, DedupMatch>, AuditError> =>
			Effect.gen(function* () {
				const archived = new Map<AuditInput, DedupMatch>();
				const sealed = yield* loadSegmentBounds(runtime);
				for (const seg of [...sealed].reverse()) {
					const candidates = prepared.filter(
						({ input, resolvedId, draft }) =>
							!archived.has(input) &&
							(segmentMayHold(seg, resolvedId.lookupIds) ||
								(draft.kind === "action" &&
									draft.thread !== undefined &&
									draft.entry !== undefined &&
									seg.actionThreads.has(draft.thread))),
					);
					if (candidates.length === 0) continue;
					yield* readDb(seg.path, true, (reader) => {
						for (const { input, resolvedId, draft } of candidates) {
							const match = identitySync(reader, resolvedId.lookupIds, draft);
							if (match !== undefined) archived.set(input, match);
						}
					});
				}
				return archived;
			});

		const append = (
			inputs: readonly AuditInput[],
			after?: AuditAfter,
		): Effect.Effect<readonly AuditReceipt[], AuditError> =>
			runSerialized(() =>
				Effect.gen(function* () {
					// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): attempt pending seal opportunistically before append; if rotation is locked or checkpoint-busy, defer sealing and continue appending to the live DB so appends and the audit queue never stall or latch unwritable.
					const pendingSeal = yield* Effect.result(completePendingSealIfAny(runtime));
					if (pendingSeal._tag === "Failure") {
						if (!isDeferrableSealError(pendingSeal.failure)) {
							return yield* Effect.fail(pendingSeal.failure);
						}
						runtime.sealDeferred = true;
						if (!runtime.activeConn) yield* openActiveDb(runtime);
					}
					// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): resolve and redact every audit requestId and draft before deduplication so secrets never hit disk while distinct secret-bearing IDs preserve unique hashed identity and callers receive their original requestId.
					const prepared = yield* attempt(
						() =>
							inputs.map((input) => ({
								input,
								resolvedId: resolveAuditRequestId(input.requestId, runtime.redactor),
								draft: safeAuditDraft(input.record, runtime.redactor),
							})),
						"invalid_input",
					);
					const archived = yield* findArchived(prepared);
					const committedPoints: SignedAuditCheckpoint[] = [];
					let afterFailed = false;
					const outcome = yield* Effect.result(
						writeLive(runtime, (tx) =>
							Effect.gen(function* () {
								let tip = (yield* readHeadTx(tx)) ?? runtime.priorTip;
								const receipts: AuditReceipt[] = [];
								for (const { input, resolvedId, draft } of prepared) {
									const existing =
										archived.get(input) ?? (yield* identityTx(tx, resolvedId.lookupIds, draft));
									if (existing !== undefined) {
										receipts.push({
											requestId: resolvedId.callerRequestId,
											seq: existing.seq,
											duplicate: true,
											...(hasStructuralRequestConflict(existing, draft) ? { conflict: true } : {}),
										});
										continue;
									}
									tip = yield* insertRowTx(runtime, tx, resolvedId.storageId, draft, tip);
									if (tip.seq % AUDIT_CHECKPOINT_EVERY === 0) {
										const point = yield* signTipTx(runtime, tx, tip);
										if (point) committedPoints.push(point);
									}
									receipts.push({
										requestId: resolvedId.callerRequestId,
										seq: tip.seq,
										duplicate: false,
									});
								}
								// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): execute projection/cursor/spend callback inside the exact same SQLite transaction (including duplicates), isolating caller errors from ledger corruption classification.
								if (after) {
									yield* Effect.suspend(() => after(tx, receipts)).pipe(
										Effect.catchCause((cause) => {
											afterFailed = true;
											const original = Cause.squash(cause);
											return Effect.fail(
												original instanceof AuditError
													? original
													: new AuditError({
															code: "storage_failed",
															message:
																original instanceof Error ? original.message : String(original),
															cause: original,
														}),
											);
										}),
									);
								}
								return receipts;
							}),
						),
					);
					if (outcome._tag === "Failure") {
						if (!afterFailed && outcome.failure.code === "corrupt") {
							yield* quarantineDamaged(runtime, outcome.failure.seq ?? runtime.priorTip.seq + 1);
						}
						return yield* Effect.fail(outcome.failure);
					}
					const receipts = outcome.success;
					for (const point of committedPoints) emitCommitted(runtime, point);
					const fresh = receipts.filter((receipt) => !receipt.duplicate);
					if (fresh.length > 0) runtime.checkpointRecovery.progress();
					if (fresh.some((receipt) => receipt.seq % AUDIT_CHECKPOINT_EVERY === 0)) {
						setCheckpointHealth(runtime, false);
					}
					const liveBytes = ["", "-wal"].reduce(
						(sum, suffix) =>
							sum + (lstatSync(`${runtime.dbPath}${suffix}`, { throwIfNoEntry: false })?.size ?? 0),
						0,
					);
					if (fresh.length > 0 && liveBytes >= runtime.segmentBytesThreshold) {
						// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): opportunistic post-append rotation failures (e.g. busy reader) must never fail an already-committed append or latch the audit queue.
						const sealExit = yield* Effect.exit(sealInternal(runtime));
						if (!Exit.isSuccess(sealExit)) {
							runtime.sealDeferred = true;
							if (!runtime.activeConn) yield* Effect.ignore(openActiveDb(runtime));
						}
					}
					yield* armCheckpoint(runtime);
					return receipts;
				}),
			);

		const records = (
			filter: AuditFilter = {},
			extra = 0,
		): Effect.Effect<AuditRecord[], AuditError> =>
			runSerialized(() =>
				Effect.gen(function* () {
					const requested = filter.limit ?? AUDIT_QUERY_MAX_LIMIT;
					if (!Number.isSafeInteger(requested) || requested < 1) {
						return yield* Effect.fail(invalidRange("Invalid audit page size"));
					}
					const limit = Math.min(AUDIT_QUERY_MAX_LIMIT, requested) + extra;
					if (
						filter.fromSeq !== undefined &&
						(!Number.isSafeInteger(filter.fromSeq) || filter.fromSeq < 0)
					) {
						return yield* Effect.fail(invalidRange("Invalid audit sequence"));
					}
					const sinceMs = filter.since === undefined ? undefined : Date.parse(filter.since);
					if (sinceMs !== undefined && !Number.isFinite(sinceMs)) {
						return yield* Effect.fail(invalidRange("Invalid audit time"));
					}
					const result: AuditRecord[] = [];
					const collect = (db: SyncReadDb): void => {
						if (result.length >= limit) return;
						const { sql, args } = buildSelectClause(filter, sinceMs, limit - result.length);
						for (const row of db.all<{ record: string }>(sql, ...args)) {
							result.push(JSON.parse(row.record) as AuditRecord);
						}
					};
					for (const seg of yield* loadSegmentBounds(runtime)) {
						if (seg.last < (filter.fromSeq ?? 1)) continue;
						if (sinceMs !== undefined && seg.lastAtMs !== null && seg.lastAtMs < sinceMs) continue;
						yield* readDb(seg.path, true, collect);
						if (result.length >= limit) return result;
					}
					yield* readLive(runtime, collect);
					return result;
				}),
			);

		const query = (filter: AuditFilter = {}): Effect.Effect<AuditQueryResult, AuditError> =>
			Effect.map(records(filter, 1), (rows) => {
				const limit = Math.min(AUDIT_QUERY_MAX_LIMIT, filter.limit ?? AUDIT_QUERY_MAX_LIMIT);
				const next = rows.length > limit ? rows.pop() : undefined;
				return next !== undefined ? { records: rows, nextSeq: next.seq } : { records: rows };
			});

		const explain = (seq: number) =>
			Effect.map(records({ fromSeq: seq, limit: 1 }), ([row]) =>
				row && row.seq === seq ? { seq, explanation: explainAuditRecord(row) } : undefined,
			);

		const receipt = (rawRequestId: string): Effect.Effect<AuditReceipt | undefined, AuditError> =>
			runSerialized(
				() =>
					Effect.gen(function* () {
						const resolvedId = yield* attempt(
							() => resolveAuditRequestId(rawRequestId, runtime.redactor),
							"invalid_input",
						);
						const lookup = (db: SyncReadDb) =>
							db.get<{ seq: number }>(BY_REQUEST_SQL, ...resolvedId.lookupIds)?.seq;
						let seq = yield* readLive(runtime, lookup);
						for (const seg of seq === undefined
							? [...(yield* loadSegmentBounds(runtime))].reverse()
							: []) {
							if (!segmentMayHold(seg, resolvedId.lookupIds)) continue;
							seq = yield* readDb(seg.path, true, lookup);
							if (seq !== undefined) break;
						}
						return seq === undefined
							? undefined
							: { requestId: resolvedId.callerRequestId, seq, duplicate: true };
					}),
				false,
			);

		const checkpoints = (
			afterSeq: number,
			limit: number,
		): Effect.Effect<{ readonly checkpoints: readonly SignedAuditCheckpoint[] }, AuditError> =>
			runSerialized(() =>
				Effect.gen(function* () {
					if (
						!Number.isSafeInteger(afterSeq) ||
						afterSeq < 0 ||
						!Number.isSafeInteger(limit) ||
						limit < 1 ||
						limit > AUDIT_QUERY_MAX_LIMIT
					) {
						return yield* Effect.fail(invalidRange("Invalid checkpoint range"));
					}
					const out: SignedAuditCheckpoint[] = [];
					const collect = (db: SyncReadDb): void => {
						if (out.length >= limit) return;
						const rows = db.all<{
							seq: number;
							hash: Uint8Array;
							signature: Uint8Array;
							host: string;
						}>(
							"SELECT c.seq, c.hash, c.signature, json_extract(a.record, '$.host') AS host FROM audit_checkpoints c JOIN audit_records a ON a.seq = c.seq WHERE c.seq > ? ORDER BY c.seq LIMIT ?",
							afterSeq,
							limit - out.length,
						);
						for (const row of rows) {
							out.push({
								host: row.host,
								seq: row.seq,
								hash: hexEncode(row.hash),
								signature: base64UrlEncode(row.signature),
							});
						}
					};
					for (const seg of yield* listSegments(runtime.home)) {
						if (seg.last <= afterSeq) continue;
						yield* readDb(seg.path, true, collect);
						if (out.length >= limit) return { checkpoints: out };
					}
					yield* readLive(runtime, collect);
					return { checkpoints: out };
				}),
			);

		const markCheckpointsPublished = (throughSeq: number): Effect.Effect<void, AuditError> =>
			runSerialized(
				() =>
					Effect.flatMap(requireActiveConn(runtime), (conn) =>
						stored(
							conn.writeImmediate((tx) => {
								tx.run(
									"UPDATE audit_checkpoints SET published = 1 WHERE seq <= ? AND published = 0",
									throughSeq,
								);
							}),
						),
					),
				false,
			);

		const purge = (
			before: string,
			requestId: string,
			by: string,
		): Effect.Effect<AuditPurgeResult, AuditError> =>
			runSerialized(() =>
				Effect.gen(function* () {
					yield* attempt(() => purgeDate(before), "invalid_input");
					if (!requestId || !by) {
						return yield* Effect.fail(
							new AuditError({ code: "invalid_input", message: "Missing owner purge identity" }),
						);
					}
					// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): refuse to execute purge segment deletion without a cryptographic signature verifier.
					if (!runtime.verifier) {
						return yield* Effect.fail(
							new AuditError({
								code: "verification_failed",
								message: "Audit purge requires a cryptographic signature verifier",
							}),
						);
					}
					const resolved = yield* attempt(
						() => resolveAuditRequestId(requestId, runtime.redactor),
						"invalid_input",
					);
					yield* completePendingSealIfAny(runtime);
					yield* requireVerifiedChain(runtime);
					return yield* withRotationLock(
						runtime,
						Effect.gen(function* () {
							const files = yield* listSegments(runtime.home);
							const key = `audit.purge:${resolved.storageId}`;
							const lookupPurge = (db: SyncReadDb): PurgeCandidate | undefined => {
								const row = db.get<{
									seq: number;
									prev_hash: Uint8Array;
									hash: Uint8Array;
									at: string;
									record: string;
									signature: Uint8Array | null;
								}>(
									"SELECT a.seq, a.prev_hash, a.hash, a.at, a.record, c.signature FROM audit_records a LEFT JOIN audit_checkpoints c ON c.seq = a.seq AND c.hash = a.hash WHERE a.request_id = ? OR a.request_id = ? LIMIT 1",
									`audit.purge:${resolved.lookupIds[0]}`,
									`audit.purge:${resolved.lookupIds[1]}`,
								);
								return row
									? purgeCandidate(
											row,
											hexEncode(row.prev_hash),
											hexEncode(row.hash),
											row.signature,
										)
									: undefined;
							};
							let existing = yield* readLive(runtime, lookupPurge);
							for (const seg of existing ? [] : [...files].reverse()) {
								existing = yield* readDb(seg.path, true, lookupPurge);
								if (existing) break;
							}
							if (existing) {
								if (existing.purge.before !== before || existing.byDevice !== by) {
									return yield* Effect.fail(
										new AuditError({
											code: "purge_conflict",
											message: "Purge request ID already used",
										}),
									);
								}
								yield* verifyPurgeSignature(existing, runtime.verifier, true);
								yield* attempt(() => {
									writePurgeAnchorSync(runtime.home, existing, runtime.options.host);
									removePurgedPrefixSync(runtime, existing.purge.throughSeq);
								});
								return {
									segments: existing.purge.segments,
									throughSeq: existing.purge.throughSeq,
								};
							}

							const anchor = inspectPurgeAnchorSync(runtime.home, runtime.options.host);
							const firstLive = yield* readLive(runtime, (tx) =>
								tx.get<{ seq: number }>(FIRST_SQL),
							);
							const earliestSurvivingSeq = files[0]?.first ?? firstLive?.seq;
							const priorBoundary = yield* purgeBoundary(
								files,
								yield* readLive(runtime, (tx) => newestPurgeCandidateSync(tx)),
								runtime.verifier,
								true,
								earliestSurvivingSeq !== undefined &&
									earliestSurvivingSeq > 1 &&
									anchor.status === "valid"
									? anchor.candidate
									: undefined,
							);
							const purgePayload = yield* eligiblePrefix(files, priorBoundary.tip, before);
							const draft = yield* purgeDraft(runtime, by, before);
							const committed = yield* writeLive(runtime, (tx) =>
								Effect.gen(function* () {
									const tip = (yield* readHeadTx(tx)) ?? runtime.priorTip;
									return yield* insertPurgeTx(runtime, tx, key, draft, tip, purgePayload, by);
								}),
							);
							const candidate = yield* readLive(runtime, (tx) => newestPurgeCandidateSync(tx));
							yield* verifyPurgeSignature(candidate, runtime.verifier, true);
							yield* attempt(() =>
								writePurgeAnchorSync(runtime.home, candidate, runtime.options.host),
							);
							emitCommitted(runtime, committed);
							yield* attempt(() => removePurgedPrefixSync(runtime, purgePayload.throughSeq));
							return { segments: purgePayload.segments, throughSeq: purgePayload.throughSeq };
						}),
					);
				}),
			);

		const latestActionEntry = (thread: string): Effect.Effect<string | undefined, AuditError> =>
			runSerialized(() =>
				Effect.gen(function* () {
					let best: bigint | undefined;
					const visit = (db: SyncReadDb): void => {
						const n = parseNumericEntryId(
							db.get<{ entry: string }>(
								"SELECT entry_id AS entry FROM audit_records WHERE thread = ? AND kind = 'action' AND entry_id NOT GLOB '*[^0-9]*' AND length(entry_id) > 0 ORDER BY length(entry) DESC, entry_id DESC LIMIT 1",
								thread,
							)?.entry,
						);
						if (n !== undefined && (best === undefined || n > best)) best = n;
					};
					for (const seg of yield* listSegments(runtime.home)) yield* readDb(seg.path, true, visit);
					yield* readLive(runtime, visit);
					return best?.toString();
				}),
			);

		const reconnectCursor = (
			thread: string,
			daemonCursorEntry: string | undefined,
		): Effect.Effect<string | undefined, AuditError> =>
			// invariant(01-effect-v4-core-layers-protocol-store §AuditLedgerLive): reconnectCursor is strictly read-only and returns the lesser of audit's newest action entry and the daemon cursor without mutating global cursor state.
			Effect.map(latestActionEntry(thread), (auditEntry) => {
				const auditNum = parseNumericEntryId(auditEntry);
				const daemonNum = parseNumericEntryId(daemonCursorEntry);
				if (auditNum === undefined || daemonNum === undefined) return undefined;
				if (auditNum < daemonNum) return auditNum.toString();
				return daemonNum.toString();
			});

		const resumePendingCheckpoint = (): Effect.Effect<void, AuditError> =>
			runSerialized(
				() =>
					Effect.suspend(() => {
						runtime.checkpointRecovery.progress();
						return armCheckpoint(runtime);
					}),
				false,
			);

		const close = closeOnce(
			Effect.gen(function* () {
				runtime.closed = true;
				yield* cancelCheckpointTimer(runtime);
				yield* runtime.serialLock.withPermits(1)(closeActiveDb(runtime, true));
			}).pipe(Effect.ensuring(Effect.sync(() => runtime.writerLease.release()))),
		);

		yield* Scope.addFinalizer(runtime.scope, Effect.ignore(close()));

		return {
			host: options.host,
			home: runtime.home,
			append,
			query,
			records: (filter) => records(filter),
			explain,
			receipt,
			checkpoints,
			markCheckpointsPublished,
			seal: () => runSerialized(() => sealInternal(runtime), false),
			purge,
			verify: (witnesses) => verifyAuditChain(runtime.home, witnesses, runtime.verifier),
			latestActionEntry,
			reconnectCursor,
			resumePendingCheckpoint,
			availableBytes: runtime.availableBytes,
			isCheckpointUnwritable: () => runtime.checkpointUnwritable,
			isSealDeferred: () => runtime.sealDeferred,
			close,
		};
	});
}

export function AuditLedgerLive(
	options: AuditLedgerOptions,
): Layer.Layer<AuditLedger, AuditError, Redactor> {
	return Layer.effect(AuditLedger, makeAuditLedger(options));
}

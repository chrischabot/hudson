import type { Database } from "bun:sqlite";
import { canonicalJson, type JsonValue } from "@hudson/protocol/canonical";
import { derivedKey, hexEncode, randomBytes } from "@hudson/protocol/crypto";
import type { OutboxReconcileResult, OutboxSettlement } from "@hudson/shared/outbox";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const EFFECT_REPLAY_CLASSES = [
	"read",
	"idempotent",
	"keyed",
	"reattachable",
	"unrepeatable",
] as const;
export type EffectReplay = (typeof EFFECT_REPLAY_CLASSES)[number];
const EFFECT_JOURNAL_STATES = ["pending", "committed", "failed", "unknown"] as const;
type EffectJournalState = (typeof EFFECT_JOURNAL_STATES)[number];
type EffectSettlement<T extends JsonValue = JsonValue> = OutboxSettlement<T>;

export const EFFECT_SETTLEMENT_CHANNEL = "policy.settlement";

export class EffectConflictError extends Schema.TaggedError<EffectConflictError>()(
	"EffectConflictError",
	{
		code: Schema.Literals(["payload_digest_mismatch", "outbox_payload_conflict"]),
		effectKey: Schema.String,
		expectedDigest: Schema.String,
		actualDigest: Schema.String,
		message: Schema.String,
	},
) {}

export class EffectJournalError extends Schema.TaggedError<EffectJournalError>()(
	"EffectJournalError",
	{
		code: Schema.Literals([
			"storage_error",
			"invalid_settlement",
			"aborted",
			"invalid_identity",
			"invalid_restart_limit",
		]),
		message: Schema.String,
	},
) {}

export function derivePolicyEffectKey(thread: string, task: string, digest: string): string {
	return derivedKey(thread, task, digest);
}

function settlementMessageId(effectKey: string, kind: EffectSettlement["kind"]): string {
	return `${EFFECT_SETTLEMENT_CHANNEL}:${kind}:${effectKey}`;
}

function isReplayableAfterAmbiguity(replay: EffectReplay): boolean {
	return replay === "read" || replay === "idempotent" || replay === "keyed";
}

function validateEffectSettlement<T extends JsonValue>(value: unknown): EffectSettlement<T> {
	if (value === undefined || value === null) return { kind: "unknown" };
	if (typeof value === "object" && !Array.isArray(value)) {
		const record = value as Record<string, unknown>;
		if (record.kind === "done" && record.receipt !== undefined) {
			return { kind: "done", receipt: record.receipt as T };
		}
		if (record.kind === "failed" && typeof record.reason === "string") {
			return { kind: "failed", reason: record.reason };
		}
		if (record.kind === "abandoned" && typeof record.reason === "string") {
			return { kind: "abandoned", reason: record.reason };
		}
		if (record.kind === "unknown") {
			const retryAfterMs = record.retryAfterMs;
			const reason = record.reason;
			if (
				retryAfterMs !== undefined &&
				(typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs < 0)
			) {
				throw new EffectJournalError({
					code: "invalid_settlement",
					message: "Invalid retryAfterMs on unknown settlement",
				});
			}
			if (reason !== undefined && typeof reason !== "string") {
				throw new EffectJournalError({
					code: "invalid_settlement",
					message: "Invalid reason on unknown settlement",
				});
			}
			return {
				kind: "unknown",
				...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
				...(reason !== undefined ? { reason } : {}),
			};
		}
	}
	throw new EffectJournalError({
		code: "invalid_settlement",
		message: "Invalid durable effect settlement",
	});
}

const EFFECT_SQL_SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS policy_effect_journal (
	effect_key TEXT PRIMARY KEY NOT NULL,
	thread_id TEXT,
	conversation_id INTEGER,
	task_id TEXT,
	payload_digest TEXT,
	replay_class TEXT NOT NULL CHECK (replay_class IN ('read', 'idempotent', 'keyed', 'reattachable', 'unrepeatable')),
	intent_nonce TEXT NOT NULL,
	state TEXT NOT NULL CHECK (state IN ('pending', 'committed', 'failed', 'unknown')),
	settlement_json TEXT,
	created_ms INTEGER NOT NULL,
	updated_ms INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_policy_effect_journal_state
	ON policy_effect_journal (state, updated_ms);

CREATE INDEX IF NOT EXISTS idx_policy_effect_journal_task
	ON policy_effect_journal (thread_id, task_id);

CREATE TABLE IF NOT EXISTS policy_effect_outbox (
	message_id TEXT PRIMARY KEY NOT NULL,
	effect_key TEXT NOT NULL,
	channel TEXT NOT NULL,
	target TEXT NOT NULL,
	thread_id TEXT NOT NULL,
	conversation_id INTEGER NOT NULL,
	task_id INTEGER NOT NULL,
	settlement_json TEXT NOT NULL,
	created_ms INTEGER NOT NULL,
	delivered_ms INTEGER
) STRICT;

CREATE INDEX IF NOT EXISTS idx_policy_effect_outbox_effect
	ON policy_effect_outbox (effect_key, created_ms);
`;

export function ensureEffectSchema(db: Database): void {
	db.exec(EFFECT_SQL_SCHEMA_V1);
}

interface EffectJournalRecord {
	readonly effectKey: string;
	readonly threadId?: string;
	readonly conversationId?: number;
	readonly taskId?: string;
	readonly payloadDigest?: string;
	readonly replay: EffectReplay;
	readonly intentNonce: string;
	readonly state: EffectJournalState;
	readonly settlement?: EffectSettlement;
	readonly createdMs: number;
	readonly updatedMs: number;
}

interface EffectJournalRow {
	readonly effect_key: string;
	readonly thread_id: string | null;
	readonly conversation_id: number | null;
	readonly task_id: string | null;
	readonly payload_digest: string | null;
	readonly replay_class: EffectReplay;
	readonly intent_nonce: string;
	readonly state: EffectJournalState;
	readonly settlement_json: string | null;
	readonly created_ms: number;
	readonly updated_ms: number;
}

interface EffectRecordMeta {
	readonly threadId?: string;
	readonly conversationId?: number;
	readonly taskId?: string | number;
}

interface EffectOperation<T extends JsonValue, E = unknown, R = never> {
	readonly execute: (key: string, signal?: AbortSignal) => Effect.Effect<EffectSettlement<T>, E, R>;
	readonly reconcile?: (
		key: string,
		signal?: AbortSignal,
	) => Effect.Effect<Option.Option<EffectSettlement<T>>, E, R>;
}

interface WithEffectOptions<T extends JsonValue, E = unknown, R = never> {
	readonly key: string;
	readonly replay: EffectReplay;
	readonly threadId?: string;
	readonly conversationId?: number;
	readonly taskId?: string | number;
	readonly payloadDigest?: string;
	readonly operation: EffectOperation<T, E, R>;
	readonly signal?: AbortSignal;
	readonly barrier?: Effect.Effect<void, EffectJournalError>;
	readonly onRecord?: (
		key: string,
		settlement: EffectSettlement<T>,
		meta?: EffectRecordMeta,
	) => Effect.Effect<void, EffectJournalError>;
}

interface EffectExecutionResult<T extends JsonValue> {
	readonly settlement: EffectSettlement<T>;
	readonly replayed: boolean;
	readonly reconciled: boolean;
	readonly state: EffectJournalState;
}

interface EffectSettlementOutboxEntry {
	readonly id: string;
	readonly channel: string;
	readonly target: string;
	readonly body: {
		readonly effectKey: string;
		readonly thread: string;
		readonly conversation: number;
		readonly task: number;
		readonly settlement: EffectSettlement;
	};
}

interface ExternalOutboxMessage {
	readonly id: string;
	readonly channel: string;
	readonly conversationId?: number;
	readonly producingTaskId?: number;
	readonly state: "pending" | "possibly_sent" | "sent" | "failed";
	readonly receipt?: JsonValue;
	readonly failure?: string;
}

interface SettlementReceiver {
	readonly apply: (
		input: EffectSettlementOutboxEntry["body"],
	) => Effect.Effect<Record<string, JsonValue>, EffectJournalError>;
	readonly read: (
		thread: string,
		effectKey: string,
	) => Effect.Effect<Option.Option<Record<string, JsonValue>>, EffectJournalError>;
}

interface RecoverableTaskInfo {
	readonly threadId: string;
	readonly taskId: string | number;
	readonly status: "running" | "pending";
	readonly restarts?: number;
}

export function decodeSettlementMessage(
	thread: string,
	message: {
		readonly id: string;
		readonly channel: string;
		readonly target: string;
		readonly body: unknown;
	},
): EffectSettlementOutboxEntry["body"] {
	const body = message.body;
	if (
		message.channel !== EFFECT_SETTLEMENT_CHANNEL ||
		message.target !== thread ||
		body === null ||
		typeof body !== "object" ||
		Array.isArray(body)
	) {
		throw new EffectJournalError({
			code: "invalid_identity",
			message: "Invalid policy settlement identity",
		});
	}
	const record = body as Record<string, unknown>;
	if (
		record.thread !== thread ||
		typeof record.effectKey !== "string" ||
		record.effectKey.length === 0 ||
		typeof record.conversation !== "number" ||
		!Number.isSafeInteger(record.conversation) ||
		typeof record.task !== "number" ||
		!Number.isSafeInteger(record.task)
	) {
		throw new EffectJournalError({
			code: "invalid_identity",
			message: "Invalid policy settlement identity",
		});
	}
	const settlement = validateEffectSettlement(record.settlement);
	if (
		message.id !== record.effectKey &&
		message.id !== settlementMessageId(record.effectKey, settlement.kind)
	) {
		throw new EffectJournalError({
			code: "invalid_identity",
			message: "Invalid policy settlement identity",
		});
	}
	return {
		effectKey: record.effectKey,
		thread,
		conversation: record.conversation,
		task: record.task,
		settlement,
	};
}

export function makeSettlementChannel(
	thread: string,
	receiver: SettlementReceiver,
): {
	readonly send: (
		message: EffectSettlementOutboxEntry,
	) => Effect.Effect<EffectSettlement<Record<string, JsonValue>>, EffectJournalError>;
	readonly readBack: (
		message: EffectSettlementOutboxEntry,
	) => Effect.Effect<OutboxReconcileResult<Record<string, JsonValue>>, EffectJournalError>;
} {
	const send = (message: EffectSettlementOutboxEntry) =>
		Effect.gen(function* () {
			const input = yield* Effect.try({
				try: () => decodeSettlementMessage(thread, message),
				catch: (error) =>
					error instanceof EffectJournalError
						? error
						: new EffectJournalError({
								code: "invalid_identity",
								message: error instanceof Error ? error.message : String(error),
							}),
			});
			const receipt = yield* receiver.apply(input);
			return { kind: "done" as const, receipt: { ...receipt } };
		});

	return {
		send,
		readBack: (message) =>
			Effect.gen(function* () {
				const input = yield* Effect.try({
					try: () => decodeSettlementMessage(thread, message),
					catch: (error) =>
						error instanceof EffectJournalError
							? error
							: new EffectJournalError({
									code: "invalid_identity",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
				const existing = yield* receiver.read(thread, input.effectKey);
				if (Option.isNone(existing)) return { kind: "absent" as const };
				return yield* send(message);
			}),
	};
}

function settlementToState(settlement: EffectSettlement): EffectJournalState {
	switch (settlement.kind) {
		case "done":
			return "committed";
		case "failed":
		case "abandoned":
			return "failed";
		case "unknown":
			return "unknown";
	}
}

function decodeRow(row: EffectJournalRow): EffectJournalRecord {
	const settlement =
		row.settlement_json !== null
			? validateEffectSettlement(JSON.parse(row.settlement_json))
			: undefined;
	return {
		effectKey: row.effect_key,
		...(row.thread_id !== null ? { threadId: row.thread_id } : {}),
		...(row.conversation_id !== null ? { conversationId: row.conversation_id } : {}),
		...(row.task_id !== null ? { taskId: row.task_id } : {}),
		...(row.payload_digest !== null ? { payloadDigest: row.payload_digest } : {}),
		replay: row.replay_class,
		intentNonce: row.intent_nonce,
		state: row.state,
		...(settlement !== undefined ? { settlement } : {}),
		createdMs: row.created_ms,
		updatedMs: row.updated_ms,
	};
}

export interface PolicyEffectService {
	readonly withEffect: <T extends JsonValue, E = unknown, R = never>(
		options: WithEffectOptions<T, E, R>,
	) => Effect.Effect<EffectExecutionResult<T>, EffectConflictError | EffectJournalError, R>;
	readonly read: (
		effectKey: string,
	) => Effect.Effect<Option.Option<EffectJournalRecord>, EffectJournalError>;
	readonly markInterrupted: (
		effectKey: string,
	) => Effect.Effect<EffectSettlement, EffectJournalError>;
	readonly bindSettledEffects: (
		threadId: string,
		taskId: string | number,
	) => Effect.Effect<
		readonly { readonly key: string; readonly kind: EffectSettlement["kind"] }[],
		EffectJournalError
	>;
	readonly bindInterruptedEffects: (
		threadId: string,
		taskId: string | number,
		record?: (
			key: string,
			settlement: EffectSettlement,
			meta?: EffectRecordMeta,
		) => Effect.Effect<void, EffectJournalError>,
	) => Effect.Effect<
		readonly { readonly key: string; readonly kind: EffectSettlement["kind"] }[],
		EffectJournalError
	>;
	readonly recoverEffectsBeforeOpen: (params: {
		readonly restartLimit: number;
		readonly tasks: readonly RecoverableTaskInfo[];
		readonly readExisting?: (
			key: string,
		) => Effect.Effect<Option.Option<EffectSettlement>, EffectJournalError>;
		readonly record?: (
			key: string,
			settlement: EffectSettlement,
			meta?: EffectRecordMeta,
		) => Effect.Effect<void, EffectJournalError>;
	}) => Effect.Effect<number, EffectJournalError>;
	readonly enqueueSettlement: (params: {
		readonly thread: string;
		readonly conversation: number;
		readonly task: number;
		readonly effectKey: string;
		readonly settlement: EffectSettlement;
	}) => Effect.Effect<EffectSettlementOutboxEntry, EffectConflictError | EffectJournalError>;
	readonly recordOutboxMessageSettlement: (params: {
		readonly thread: string;
		readonly effectKey: string;
		readonly message: ExternalOutboxMessage;
	}) => Effect.Effect<
		Option.Option<EffectSettlementOutboxEntry>,
		EffectConflictError | EffectJournalError
	>;
	readonly listPendingSettlements: (
		thread?: string,
	) => Effect.Effect<readonly EffectSettlementOutboxEntry[], EffectJournalError>;
	readonly markSettlementDelivered: (messageId: string) => Effect.Effect<void, EffectJournalError>;
}

interface PolicyEffectConfig {
	readonly db: Database;
	readonly defaultBarrier?: Effect.Effect<void, EffectJournalError>;
	readonly defaultRecord?: (
		key: string,
		settlement: EffectSettlement,
		meta?: EffectRecordMeta,
	) => Effect.Effect<void, EffectJournalError>;
}

export function makePolicyEffectService(
	config: PolicyEffectConfig,
): Effect.Effect<PolicyEffectService> {
	return Effect.sync(() => {
		const { db } = config;
		ensureEffectSchema(db);

		const selectStmt = db.prepare<EffectJournalRow, [string]>(
			"SELECT effect_key, thread_id, conversation_id, task_id, payload_digest, replay_class, intent_nonce, state, settlement_json, created_ms, updated_ms FROM policy_effect_journal WHERE effect_key = ?",
		);
		const selectByTaskStmt = db.prepare<EffectJournalRow, [string, string]>(
			"SELECT effect_key, thread_id, conversation_id, task_id, payload_digest, replay_class, intent_nonce, state, settlement_json, created_ms, updated_ms FROM policy_effect_journal WHERE thread_id = ? AND task_id = ? ORDER BY created_ms ASC, effect_key ASC",
		);
		const insertIntentStmt = db.prepare<
			unknown,
			[
				string,
				string | null,
				number | null,
				string | null,
				string | null,
				EffectReplay,
				string,
				number,
				number,
			]
		>(
			"INSERT OR IGNORE INTO policy_effect_journal (effect_key, thread_id, conversation_id, task_id, payload_digest, replay_class, intent_nonce, state, settlement_json, created_ms, updated_ms) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)",
		);
		const updateSettlementStmt = db.prepare<unknown, [EffectJournalState, string, number, string]>(
			"UPDATE policy_effect_journal SET state = ?, settlement_json = ?, updated_ms = ? WHERE effect_key = ? AND (state = 'pending' OR state = 'unknown')",
		);
		const selectOutboxByIdStmt = db.prepare<
			{
				message_id: string;
				effect_key: string;
				channel: string;
				target: string;
				thread_id: string;
				conversation_id: number;
				task_id: number;
				settlement_json: string;
			},
			[string]
		>(
			"SELECT message_id, effect_key, channel, target, thread_id, conversation_id, task_id, settlement_json FROM policy_effect_outbox WHERE message_id = ?",
		);
		const insertOutboxStmt = db.prepare<
			unknown,
			[string, string, string, string, string, number, number, string, number]
		>(
			"INSERT INTO policy_effect_outbox (message_id, effect_key, channel, target, thread_id, conversation_id, task_id, settlement_json, created_ms, delivered_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
		);
		const listOutboxAllStmt = db.prepare<
			{
				message_id: string;
				effect_key: string;
				channel: string;
				target: string;
				thread_id: string;
				conversation_id: number;
				task_id: number;
				settlement_json: string;
			},
			[]
		>(
			"SELECT message_id, effect_key, channel, target, thread_id, conversation_id, task_id, settlement_json FROM policy_effect_outbox WHERE delivered_ms IS NULL ORDER BY created_ms ASC, message_id ASC",
		);
		const listOutboxThreadStmt = db.prepare<
			{
				message_id: string;
				effect_key: string;
				channel: string;
				target: string;
				thread_id: string;
				conversation_id: number;
				task_id: number;
				settlement_json: string;
			},
			[string]
		>(
			"SELECT message_id, effect_key, channel, target, thread_id, conversation_id, task_id, settlement_json FROM policy_effect_outbox WHERE delivered_ms IS NULL AND thread_id = ? ORDER BY created_ms ASC, message_id ASC",
		);
		const markDeliveredStmt = db.prepare<unknown, [number, string]>(
			"UPDATE policy_effect_outbox SET delivered_ms = ? WHERE message_id = ? AND delivered_ms IS NULL",
		);

		const inFlight = new Map<
			string,
			{
				readonly payloadDigest?: string;
				readonly deferred: Deferred.Deferred<
					EffectExecutionResult<JsonValue>,
					EffectConflictError | EffectJournalError
				>;
			}
		>();

		const readRecord = (
			effectKey: string,
		): Effect.Effect<Option.Option<EffectJournalRecord>, EffectJournalError> =>
			Effect.try({
				try: () => {
					const row = selectStmt.get(effectKey);
					return row ? Option.some(decodeRow(row)) : Option.none();
				},
				catch: (error) =>
					error instanceof EffectJournalError
						? error
						: new EffectJournalError({
								code: "storage_error",
								message: error instanceof Error ? error.message : String(error),
							}),
			});

		const assertDigestMatches = (
			effectKey: string,
			storedDigest: string | undefined,
			incomingDigest: string | undefined,
		): Effect.Effect<void, EffectConflictError> => {
			if (storedDigest !== incomingDigest) {
				return Effect.fail(
					new EffectConflictError({
						code: "payload_digest_mismatch",
						effectKey,
						expectedDigest: storedDigest ?? "<missing>",
						actualDigest: incomingDigest ?? "<missing>",
						message: `Effect key ${effectKey} payload digest mismatch`,
					}),
				);
			}
			return Effect.void;
		};

		const storeSettlement = <T extends JsonValue>(
			effectKey: string,
			settlement: EffectSettlement<T>,
		): Effect.Effect<EffectJournalRecord, EffectJournalError> =>
			Effect.gen(function* () {
				const serialized = yield* Effect.try({
					try: () => {
						const validated = validateEffectSettlement<T>(settlement);
						return {
							validated,
							json: canonicalJson(validated),
						};
					},
					catch: (error) =>
						error instanceof EffectJournalError
							? error
							: new EffectJournalError({
									code: "invalid_settlement",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
				const now = yield* Clock.currentTimeMillis;
				return yield* Effect.try({
					try: () => {
						const state = settlementToState(serialized.validated);
						updateSettlementStmt.run(state, serialized.json, now, effectKey);
						const row = selectStmt.get(effectKey);
						if (!row) {
							throw new EffectJournalError({
								code: "storage_error",
								message: `Effect journal entry missing for ${effectKey}`,
							});
						}
						return decodeRow(row);
					},
					catch: (error) =>
						error instanceof EffectJournalError
							? error
							: new EffectJournalError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
			});

		const buildRecordMeta = (
			record: EffectJournalRecord | undefined,
			options?: {
				readonly threadId?: string;
				readonly conversationId?: number;
				readonly taskId?: string | number;
			},
		): EffectRecordMeta => {
			const threadId = options?.threadId ?? record?.threadId;
			const conversationId = options?.conversationId ?? record?.conversationId;
			const taskId = options?.taskId ?? record?.taskId;
			return {
				...(threadId !== undefined ? { threadId } : {}),
				...(conversationId !== undefined ? { conversationId } : {}),
				...(taskId !== undefined ? { taskId } : {}),
			};
		};

		const claimOrReadIntent = (
			effectKey: string,
			replay: EffectReplay,
			payloadDigest: string | undefined,
			nonce: string,
			threadId: string | undefined,
			conversationId: number | undefined,
			taskId: string | number | undefined,
		): Effect.Effect<EffectJournalRecord, EffectConflictError | EffectJournalError> =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const row = yield* Effect.try({
					try: () => {
						insertIntentStmt.run(
							effectKey,
							threadId ?? null,
							conversationId !== undefined && Number.isSafeInteger(conversationId)
								? conversationId
								: null,
							taskId !== undefined ? String(taskId) : null,
							payloadDigest ?? null,
							replay,
							nonce,
							now,
							now,
						);
						const found = selectStmt.get(effectKey);
						if (!found) {
							throw new EffectJournalError({
								code: "storage_error",
								message: `Failed to claim intent for ${effectKey}`,
							});
						}
						return decodeRow(found);
					},
					catch: (error) =>
						error instanceof EffectJournalError
							? error
							: new EffectJournalError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
				yield* assertDigestMatches(effectKey, row.payloadDigest, payloadDigest);
				return row;
			});

		const runEffect = <T extends JsonValue, E, R>(
			options: WithEffectOptions<T, E, R>,
		): Effect.Effect<EffectExecutionResult<T>, EffectConflictError | EffectJournalError, R> =>
			Effect.uninterruptibleMask((restore) =>
				Effect.gen(function* () {
					if (options.signal?.aborted) {
						return yield* new EffectJournalError({
							code: "aborted",
							message: "Effect execution aborted",
						});
					}
					const recordHook = options.onRecord ?? config.defaultRecord;
					const existingOpt = yield* readRecord(options.key);
					if (Option.isSome(existingOpt)) {
						const existing = existingOpt.value;
						yield* assertDigestMatches(options.key, existing.payloadDigest, options.payloadDigest);
						if (
							(existing.state === "committed" || existing.state === "failed") &&
							existing.settlement !== undefined
						) {
							const cached = existing.settlement as EffectSettlement<T>;
							if (recordHook !== undefined) {
								yield* recordHook(options.key, cached, buildRecordMeta(existing, options));
							}
							return {
								settlement: cached,
								replayed: true,
								reconciled: false,
								state: existing.state,
							};
						}
						if (existing.state === "unknown") {
							if (options.operation.reconcile !== undefined) {
								const reconcileFn = options.operation.reconcile;
								const probeExit = yield* Effect.exit(
									restore(Effect.suspend(() => reconcileFn(options.key, options.signal))),
								);
								if (
									probeExit._tag === "Success" &&
									Option.isSome(probeExit.value) &&
									probeExit.value.value.kind !== "unknown"
								) {
									const saved = yield* storeSettlement(options.key, probeExit.value.value);
									const finalSettlement = (saved.settlement ??
										probeExit.value.value) as EffectSettlement<T>;
									if (recordHook !== undefined) {
										yield* recordHook(
											options.key,
											finalSettlement,
											buildRecordMeta(saved, options),
										);
									}
									return {
										settlement: finalSettlement,
										replayed: false,
										reconciled: true,
										state: saved.state,
									};
								}
							}
							const cachedUnknown = (existing.settlement ?? {
								kind: "unknown",
							}) as EffectSettlement<T>;
							if (recordHook !== undefined) {
								yield* recordHook(options.key, cachedUnknown, buildRecordMeta(existing, options));
							}
							return {
								settlement: cachedUnknown,
								replayed: true,
								reconciled: false,
								state: "unknown",
							};
						}
					}

					const nonce = hexEncode(randomBytes(16));
					const claimed = yield* claimOrReadIntent(
						options.key,
						options.replay,
						options.payloadDigest,
						nonce,
						options.threadId,
						options.conversationId,
						options.taskId,
					);
					if (
						(claimed.state === "committed" || claimed.state === "failed") &&
						claimed.settlement !== undefined
					) {
						const cached = claimed.settlement as EffectSettlement<T>;
						if (recordHook !== undefined) {
							yield* recordHook(options.key, cached, buildRecordMeta(claimed, options));
						}
						return {
							settlement: cached,
							replayed: true,
							reconciled: false,
							state: claimed.state,
						};
					}

					const barrier = options.barrier ?? config.defaultBarrier;
					if (barrier !== undefined) {
						yield* restore(barrier);
					}
					if (options.signal?.aborted) {
						return yield* new EffectJournalError({
							code: "aborted",
							message: "Effect execution aborted after durability barrier",
						});
					}

					const priorAttempt = claimed.intentNonce !== nonce;
					const effectiveReplay: EffectReplay = claimed.replay;
					let reconciled = false;
					let settlement: EffectSettlement<T>;

					const execExit = yield* Effect.exit(
						restore(
							Effect.gen(function* () {
								let recovered: EffectSettlement<T> | undefined;
								if (priorAttempt) {
									if (options.operation.reconcile !== undefined) {
										const reconcileFn = options.operation.reconcile;
										const probe = yield* Effect.suspend(() =>
											reconcileFn(options.key, options.signal),
										);
										if (Option.isSome(probe)) {
											recovered = probe.value;
											reconciled = true;
										}
									}
									// @guard:no-resend
									if (recovered === undefined && !isReplayableAfterAmbiguity(effectiveReplay)) {
										recovered = { kind: "unknown" };
									}
								}
								if (recovered !== undefined) return recovered;
								return yield* Effect.suspend(() =>
									options.operation.execute(options.key, options.signal),
								);
							}),
						),
					);

					if (execExit._tag === "Success") {
						const validTry = yield* Effect.result(
							Effect.try({
								try: () => {
									const validated = validateEffectSettlement<T>(execExit.value);
									canonicalJson(validated);
									return validated;
								},
								catch: () =>
									new EffectJournalError({
										code: "invalid_settlement",
										message: "Invalid settlement",
									}),
							}),
						);
						settlement = validTry._tag === "Success" ? validTry.success : { kind: "unknown" };
					} else {
						settlement = { kind: "unknown" };
					}

					const saved = yield* storeSettlement(options.key, settlement);
					const finalSettlement = (saved.settlement ?? settlement) as EffectSettlement<T>;
					if (recordHook !== undefined) {
						yield* recordHook(options.key, finalSettlement, buildRecordMeta(saved, options));
					}

					if (execExit._tag === "Failure" && Cause.hasInterruptsOnly(execExit.cause)) {
						return yield* Effect.interrupt;
					}

					return {
						settlement: finalSettlement,
						replayed: false,
						reconciled,
						state: saved.state,
					};
				}),
			);

		const withEffect: PolicyEffectService["withEffect"] = <T extends JsonValue, E, R>(
			options: WithEffectOptions<T, E, R>,
		) =>
			Effect.gen(function* () {
				if (options.signal?.aborted) {
					return yield* new EffectJournalError({
						code: "aborted",
						message: "Effect execution aborted",
					});
				}
				const active = inFlight.get(options.key);
				if (active !== undefined) {
					yield* assertDigestMatches(options.key, active.payloadDigest, options.payloadDigest);
					const joined = yield* Deferred.await(active.deferred);
					return joined as EffectExecutionResult<T>;
				}
				const deferred = yield* Deferred.make<
					EffectExecutionResult<JsonValue>,
					EffectConflictError | EffectJournalError
				>();
				inFlight.set(options.key, {
					...(options.payloadDigest !== undefined ? { payloadDigest: options.payloadDigest } : {}),
					deferred,
				});
				return yield* runEffect(options).pipe(
					Effect.onExit((exit) =>
						Effect.gen(function* () {
							if (inFlight.get(options.key)?.deferred === deferred) {
								inFlight.delete(options.key);
							}
							if (exit._tag === "Success") {
								yield* Deferred.succeed(deferred, exit.value);
							} else {
								const squashed = Cause.squash(exit.cause);
								if (
									squashed instanceof EffectConflictError ||
									squashed instanceof EffectJournalError
								) {
									yield* Deferred.fail(deferred, squashed);
								} else if (Cause.hasInterruptsOnly(exit.cause)) {
									yield* Deferred.succeed(deferred, {
										settlement: { kind: "unknown" },
										replayed: false,
										reconciled: false,
										state: "unknown",
									});
								} else {
									yield* Deferred.fail(
										deferred,
										new EffectJournalError({
											code: "storage_error",
											message: squashed instanceof Error ? squashed.message : String(squashed),
										}),
									);
								}
							}
						}),
					),
				);
			});

		const markInterrupted: PolicyEffectService["markInterrupted"] = (effectKey) =>
			Effect.gen(function* () {
				const existingOpt = yield* readRecord(effectKey);
				if (Option.isNone(existingOpt)) {
					return { kind: "unknown" as const };
				}
				const existing = existingOpt.value;
				if (existing.settlement !== undefined && existing.state !== "pending") {
					return existing.settlement;
				}
				const saved = yield* storeSettlement(effectKey, { kind: "unknown" });
				const result = saved.settlement ?? { kind: "unknown" as const };
				if (config.defaultRecord !== undefined) {
					yield* config.defaultRecord(effectKey, result);
				}
				return result;
			});

		const bindSettledEffects: PolicyEffectService["bindSettledEffects"] = (threadId, taskId) =>
			Effect.try({
				try: () =>
					selectByTaskStmt.all(threadId, String(taskId)).map((row) => {
						const decoded = decodeRow(row);
						return {
							key: decoded.effectKey,
							kind: decoded.settlement?.kind ?? ("unknown" as const),
						};
					}),
				catch: (error) =>
					error instanceof EffectJournalError
						? error
						: new EffectJournalError({
								code: "storage_error",
								message: error instanceof Error ? error.message : String(error),
							}),
			});

		const bindInterruptedEffects: PolicyEffectService["bindInterruptedEffects"] = (
			threadId,
			taskId,
			record,
		) =>
			Effect.gen(function* () {
				const rows = yield* Effect.try({
					try: () => selectByTaskStmt.all(threadId, String(taskId)),
					catch: (error) =>
						new EffectJournalError({
							code: "storage_error",
							message: error instanceof Error ? error.message : String(error),
						}),
				});
				const results: { readonly key: string; readonly kind: EffectSettlement["kind"] }[] = [];
				const hook = record ?? config.defaultRecord;
				for (const row of rows) {
					const decoded = decodeRow(row);
					const settlement: EffectSettlement =
						decoded.settlement !== undefined && decoded.state !== "pending"
							? decoded.settlement
							: ((yield* storeSettlement(decoded.effectKey, { kind: "unknown" })).settlement ?? {
									kind: "unknown",
								});
					if (hook !== undefined) {
						yield* hook(
							decoded.effectKey,
							settlement,
							buildRecordMeta(decoded, { threadId, taskId }),
						);
					}
					results.push({ key: decoded.effectKey, kind: settlement.kind });
				}
				return results;
			});

		const recoverEffectsBeforeOpen: PolicyEffectService["recoverEffectsBeforeOpen"] = (params) =>
			Effect.gen(function* () {
				if (!Number.isSafeInteger(params.restartLimit) || params.restartLimit < 1) {
					return yield* new EffectJournalError({
						code: "invalid_restart_limit",
						message: "Invalid restart limit",
					});
				}
				let recoveredCount = 0;
				const hook = params.record ?? config.defaultRecord;
				for (const task of params.tasks) {
					const onReopen = (task.restarts ?? 0) + (task.status === "running" ? 1 : 0);
					if (onReopen <= params.restartLimit) continue;
					const rows = yield* Effect.try({
						try: () => selectByTaskStmt.all(task.threadId, String(task.taskId)),
						catch: (error) =>
							new EffectJournalError({
								code: "storage_error",
								message: error instanceof Error ? error.message : String(error),
							}),
					});
					for (const row of rows) {
						const decoded = decodeRow(row);
						const existing =
							params.readExisting !== undefined
								? yield* params.readExisting(decoded.effectKey)
								: Option.none<EffectSettlement>();
						if (Option.isSome(existing) && existing.value.kind !== "unknown") continue;
						const result: EffectSettlement =
							decoded.settlement !== undefined
								? decoded.settlement
								: ((yield* storeSettlement(decoded.effectKey, { kind: "unknown" })).settlement ?? {
										kind: "unknown",
									});
						if (Option.isNone(existing) || result.kind !== "unknown") {
							if (hook !== undefined) {
								yield* hook(
									decoded.effectKey,
									result,
									buildRecordMeta(decoded, { threadId: task.threadId, taskId: task.taskId }),
								);
							}
							recoveredCount++;
						}
					}
				}
				return recoveredCount;
			});

		const enqueueSettlement: PolicyEffectService["enqueueSettlement"] = ({
			thread,
			conversation,
			task,
			effectKey,
			settlement,
		}) =>
			Effect.gen(function* () {
				const validated = yield* Effect.try({
					try: () => validateEffectSettlement(settlement),
					catch: (error) =>
						error instanceof EffectJournalError
							? error
							: new EffectJournalError({
									code: "invalid_settlement",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
				const now = yield* Clock.currentTimeMillis;
				const id = settlementMessageId(effectKey, validated.kind);
				const settlementJson = canonicalJson(validated);
				const entry: EffectSettlementOutboxEntry = {
					id,
					channel: EFFECT_SETTLEMENT_CHANNEL,
					target: thread,
					body: {
						effectKey,
						thread,
						conversation,
						task,
						settlement: validated,
					},
				};
				yield* Effect.try({
					try: () =>
						db
							.transaction(() => {
								const existing = selectOutboxByIdStmt.get(id);
								if (existing) {
									if (
										existing.effect_key !== effectKey ||
										existing.thread_id !== thread ||
										existing.conversation_id !== conversation ||
										existing.task_id !== task ||
										existing.settlement_json !== settlementJson
									) {
										throw new EffectConflictError({
											code: "outbox_payload_conflict",
											effectKey,
											expectedDigest: existing.settlement_json,
											actualDigest: settlementJson,
											message: `Conflicting settlement outbox payload for ${id}`,
										});
									}
									return;
								}
								insertOutboxStmt.run(
									id,
									effectKey,
									EFFECT_SETTLEMENT_CHANNEL,
									thread,
									thread,
									conversation,
									task,
									settlementJson,
									now,
								);
							})
							.immediate(),
					catch: (error) =>
						error instanceof EffectConflictError || error instanceof EffectJournalError
							? error
							: new EffectJournalError({
									code: "storage_error",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
				return entry;
			});

		const recordOutboxMessageSettlement: PolicyEffectService["recordOutboxMessageSettlement"] = ({
			thread,
			effectKey,
			message,
		}) =>
			Effect.gen(function* () {
				if (message.id !== effectKey || message.channel === EFFECT_SETTLEMENT_CHANNEL) {
					return yield* new EffectJournalError({
						code: "invalid_identity",
						message: "Message settlement requires the original external effect identity.",
					});
				}
				if (message.state === "pending") return Option.none();
				const conversation = message.conversationId;
				const task = message.producingTaskId;
				if (
					conversation === undefined ||
					!Number.isSafeInteger(conversation) ||
					conversation <= 0 ||
					task === undefined ||
					!Number.isSafeInteger(task) ||
					task <= 0
				) {
					return yield* new EffectJournalError({
						code: "invalid_identity",
						message: "Message settlement requires its producing conversation and task.",
					});
				}
				if (message.state === "sent" && message.receipt === undefined) {
					return yield* new EffectJournalError({
						code: "invalid_settlement",
						message: "Sent message is missing its delivery receipt.",
					});
				}
				const settlement: EffectSettlement =
					message.state === "sent"
						? { kind: "done", receipt: message.receipt ?? null }
						: message.state === "failed"
							? { kind: "failed", reason: message.failure ?? "Message delivery failed." }
							: { kind: "unknown" };
				const entry = yield* enqueueSettlement({
					thread,
					conversation,
					task,
					effectKey,
					settlement,
				});
				return Option.some(entry);
			});

		const listPendingSettlements: PolicyEffectService["listPendingSettlements"] = (thread) =>
			Effect.try({
				try: () => {
					const rows =
						thread !== undefined ? listOutboxThreadStmt.all(thread) : listOutboxAllStmt.all();
					return rows.map((row) => ({
						id: row.message_id,
						channel: row.channel,
						target: row.target,
						body: {
							effectKey: row.effect_key,
							thread: row.thread_id,
							conversation: row.conversation_id,
							task: row.task_id,
							settlement: validateEffectSettlement(JSON.parse(row.settlement_json)),
						},
					}));
				},
				catch: (error) =>
					error instanceof EffectJournalError
						? error
						: new EffectJournalError({
								code: "storage_error",
								message: error instanceof Error ? error.message : String(error),
							}),
			});

		const markSettlementDelivered: PolicyEffectService["markSettlementDelivered"] = (messageId) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				yield* Effect.try({
					try: () => {
						markDeliveredStmt.run(now, messageId);
					},
					catch: (error) =>
						new EffectJournalError({
							code: "storage_error",
							message: error instanceof Error ? error.message : String(error),
						}),
				});
			});

		return {
			withEffect,
			read: readRecord,
			markInterrupted,
			bindSettledEffects,
			bindInterruptedEffects,
			recoverEffectsBeforeOpen,
			enqueueSettlement,
			recordOutboxMessageSettlement,
			listPendingSettlements,
			markSettlementDelivered,
		};
	});
}

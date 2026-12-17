import { canonicalJsonEffect } from "@hudson/protocol/canonical";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { SqlError, SqlExecutor, SqlTransaction } from "./sql.ts";

export const OUTBOX_ABANDONMENT_HORIZON_MS = 13 * 24 * 60 * 60 * 1000;
const OUTBOX_MAX_ATTEMPT_CEILING = 5;

type ActiveOutboxState = "pending" | "sending" | "unknown";

const OutboxErrorCodeSchema = Schema.Literals([
	"invalid_bounds",
	"idempotency_conflict",
	"unregistered_effect",
	"decode_failed",
	"storage_failed",
	"key_derivation_failed",
	"target_failed",
]);

export class OutboxError extends Schema.TaggedError<OutboxError>()("OutboxError", {
	code: OutboxErrorCodeSchema,
	message: Schema.String,
	key: Schema.optionalKey(Schema.String),
	effect: Schema.optionalKey(Schema.String),
}) {}

export interface OutboxItem<P = unknown> {
	readonly seq: number;
	readonly key: string;
	readonly target: string;
	readonly effect: string;
	readonly payload: P;
	readonly priority: number;
	readonly createdAt: number;
	readonly attempts: number;
	readonly probes: number;
	readonly revision: number;
	readonly leaseUntil: number;
	readonly state: ActiveOutboxState;
	readonly nextAt: number | null;
}

export type OutboxSettlement<R = unknown> =
	| { readonly kind: "done"; readonly receipt: R }
	| { readonly kind: "failed"; readonly reason: string }
	| { readonly kind: "unknown"; readonly retryAfterMs?: number; readonly reason?: string }
	| { readonly kind: "abandoned"; readonly reason: string };

export type OutboxReconcileResult<R = unknown> = OutboxSettlement<R> | { readonly kind: "absent" };

export interface OutboxTarget<P = unknown, R = unknown> {
	readonly reconcile: (item: OutboxItem<P>) => Effect.Effect<OutboxReconcileResult<R>, OutboxError>;
	readonly send: (item: OutboxItem<P>) => Effect.Effect<OutboxSettlement<R>, OutboxError>;
}

export type OutboxRetrySchedule = {
	readonly capMs: number;
	readonly jitter: "none" | "full";
	readonly maxAttempts: number;
	readonly resetAfterMs?: number;
} & (
	| { readonly kind: "steps"; readonly steps: readonly [number, ...number[]] }
	| { readonly kind: "exponential"; readonly initialMs: number; readonly factor: number }
);

interface OutboxRetryObservation {
	readonly attempt: number;
	readonly retryAfterMs?: number;
	readonly healthyForMs?: number;
}

export interface OutboxPortService<P = unknown, R = unknown> {
	readonly due: (
		nowMs: number,
		limit: number,
		abandonmentHorizonMs?: number,
	) => Effect.Effect<readonly OutboxItem<P>[], OutboxError>;
	readonly claim: (
		item: OutboxItem<P>,
		nowMs: number,
		leaseUntilMs: number,
	) => Effect.Effect<boolean, OutboxError>;
	readonly markSending: (
		item: OutboxItem<P>,
		nowMs?: number,
	) => Effect.Effect<boolean, OutboxError>;
	readonly settle: (
		item: OutboxItem<P>,
		result: OutboxSettlement<R>,
		retryAtMs: number | null,
	) => Effect.Effect<boolean, OutboxError>;
}

export interface OutboxTable {
	readonly name: string;
	readonly key: string;
	readonly payload: string;
	readonly createdAt: string;
	readonly nextAt: string;
	readonly leaseUntil: string;
	readonly result: string;
}

const HUDSON_OUTBOX_TABLE: OutboxTable = {
	name: "hudson_outbox",
	key: "key",
	payload: "payload",
	createdAt: "createdAt",
	nextAt: "nextAt",
	leaseUntil: "leaseUntil",
	result: "result",
};

interface OutboxPortOptions {
	readonly table?: OutboxTable;
	readonly effects?: readonly string[];
}

export interface EnqueueOutboxInput<P = unknown> {
	readonly key: string;
	readonly target: string;
	readonly effect: string;
	readonly payload: P;
	readonly createdAt: number;
	readonly priority?: number;
	readonly nextAt?: number;
}

interface OutboxDispatchConfig<P = unknown, R = unknown> {
	readonly effects: ReadonlyMap<string, OutboxTarget<P, R>>;
	readonly schedule: OutboxRetrySchedule;
	readonly batch: number;
	readonly leaseMs: number;
	readonly abandonmentHorizonMs?: number;
	readonly random?: () => number;
}

interface OutboxDispatchReport {
	readonly processed: number;
	readonly done: number;
	readonly failed: number;
	readonly unknown: number;
	readonly abandoned: number;
	readonly skipped: number;
}

function defaultJitterSample(): number {
	const buf = new Uint32Array(1);
	crypto.getRandomValues(buf);
	return (buf[0] ?? 0) / 0x1_0000_0000;
}

function validateNonNegativeFinite(
	value: number,
	label: string,
): Effect.Effect<number, OutboxError> {
	if (!Number.isFinite(value) || value < 0) {
		return Effect.fail(
			new OutboxError({
				code: "invalid_bounds",
				message: `invalid ${label}`,
			}),
		);
	}
	return Effect.succeed(value);
}

export function computeOutboxBackoff(
	schedule: OutboxRetrySchedule,
	observation: OutboxRetryObservation,
	random: () => number = defaultJitterSample,
): Effect.Effect<number, OutboxError> {
	return Effect.gen(function* () {
		const cap = yield* validateNonNegativeFinite(schedule.capMs, "capMs");
		if (!Number.isSafeInteger(observation.attempt) || observation.attempt < 1) {
			return yield* new OutboxError({
				code: "invalid_bounds",
				message: "invalid retry attempt",
			});
		}
		const retryAfterMs = yield* validateNonNegativeFinite(
			observation.retryAfterMs ?? 0,
			"retryAfterMs",
		);
		let reset = false;
		if (schedule.resetAfterMs !== undefined && observation.healthyForMs !== undefined) {
			const resetAfter = yield* validateNonNegativeFinite(schedule.resetAfterMs, "resetAfterMs");
			const healthyFor = yield* validateNonNegativeFinite(observation.healthyForMs, "healthyForMs");
			reset = healthyFor >= resetAfter;
		}
		const index = reset ? 0 : observation.attempt - 1;
		let base: number;
		if (schedule.kind === "steps") {
			const step = schedule.steps[Math.min(index, schedule.steps.length - 1)];
			if (step === undefined) {
				return yield* new OutboxError({
					code: "invalid_bounds",
					message: "empty retry schedule",
				});
			}
			base = yield* validateNonNegativeFinite(step, "step");
		} else {
			if (!Number.isFinite(schedule.factor) || schedule.factor < 1) {
				return yield* new OutboxError({
					code: "invalid_bounds",
					message: "invalid retry factor",
				});
			}
			const initial = yield* validateNonNegativeFinite(schedule.initialMs, "initialMs");
			base = initial === 0 ? 0 : initial * schedule.factor ** index;
		}
		const sample = schedule.jitter === "full" ? random() : 1;
		if (!Number.isFinite(sample) || sample < 0 || sample > 1) {
			return yield* new OutboxError({
				code: "invalid_bounds",
				message: "invalid jitter sample",
			});
		}
		return Math.min(cap, Math.max(Math.floor(Math.min(cap, base) * sample), retryAfterMs));
	});
}

export function createOutboxSchema(tx: SqlTransaction): Effect.Effect<void, SqlError> {
	return Effect.gen(function* () {
		yield* tx.run(
			`CREATE TABLE IF NOT EXISTS hudson_outbox (
				seq INTEGER PRIMARY KEY,
				key TEXT UNIQUE NOT NULL,
				target TEXT NOT NULL,
				effect TEXT NOT NULL,
				payload TEXT NOT NULL,
				priority INTEGER NOT NULL DEFAULT 0,
				createdAt INTEGER NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				probes INTEGER NOT NULL DEFAULT 0,
				revision INTEGER NOT NULL DEFAULT 0,
				leaseUntil INTEGER NOT NULL DEFAULT 0,
				state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','sending','done','unknown','failed','abandoned')),
				nextAt INTEGER,
				result TEXT
			) STRICT`,
		);
		yield* tx.run(
			"CREATE INDEX IF NOT EXISTS hudson_outbox_target_priority_seq ON hudson_outbox(target, priority DESC, seq ASC) WHERE state IN ('pending','sending','unknown')",
		);
	});
}

export function enqueueOutbox<P>(
	tx: SqlTransaction,
	input: EnqueueOutboxInput<P>,
	t: OutboxTable = HUDSON_OUTBOX_TABLE,
): Effect.Effect<void, OutboxError | SqlError> {
	return Effect.gen(function* () {
		const priority = input.priority ?? 0;
		if (!Number.isSafeInteger(priority)) {
			return yield* new OutboxError({
				code: "invalid_bounds",
				message: "outbox priority must be a safe integer",
				key: input.key,
				effect: input.effect,
			});
		}
		const payloadJson = yield* canonicalJsonEffect(input.payload).pipe(
			Effect.mapError(
				(error) =>
					new OutboxError({
						code: "invalid_bounds",
						message: error.message,
						key: input.key,
						effect: input.effect,
					}),
			),
		);
		const existingOpt = yield* tx.get<{
			readonly payload: string;
			readonly target: string;
			readonly effect: string;
		}>(`SELECT ${t.payload} AS payload,target,effect FROM ${t.name} WHERE ${t.key}=?`, input.key);
		if (Option.isSome(existingOpt)) {
			const existing = existingOpt.value;
			if (
				existing.payload !== payloadJson ||
				existing.target !== input.target ||
				existing.effect !== input.effect
			) {
				return yield* new OutboxError({
					code: "idempotency_conflict",
					message: `outbox key conflict for ${input.key}`,
					key: input.key,
					effect: input.effect,
				});
			}
			return;
		}
		yield* tx.run(
			`INSERT INTO ${t.name} (${t.key},target,effect,${t.payload},priority,${t.createdAt},${t.nextAt}) VALUES(?,?,?,?,?,?,?)`,
			input.key,
			input.target,
			input.effect,
			payloadJson,
			priority,
			input.createdAt,
			input.nextAt ?? input.createdAt,
		);
	});
}

interface RawOutboxRow {
	readonly seq: number;
	readonly key: string;
	readonly target: string;
	readonly effect: string;
	readonly payload: string;
	readonly priority: number;
	readonly createdAt: number;
	readonly attempts: number;
	readonly probes: number;
	readonly revision: number;
	readonly leaseUntil: number;
	readonly state: ActiveOutboxState;
	readonly nextAt: number | null;
}

function mapSqlError(error: SqlError, key?: string): OutboxError {
	return new OutboxError({
		code: "storage_failed",
		message: error.message,
		...(key !== undefined ? { key } : {}),
	});
}

export function sqlOutboxPort<P, R>(
	exec: SqlExecutor,
	decodePayload: (raw: unknown) => Effect.Effect<P, OutboxError>,
	target?: string,
	options: OutboxPortOptions = {},
): OutboxPortService<P, R> {
	const t = options.table ?? HUDSON_OUTBOX_TABLE;
	const targetFilter = target === undefined ? "" : " AND target=?";
	const targetArgs = target === undefined ? ([] as const) : ([target] as const);
	const effects = options.effects;
	const effectFilter =
		effects === undefined ? "" : ` AND o.effect IN (${effects.map(() => "?").join(",") || "NULL"})`;
	const claimAnchors = new Map<
		string,
		{
			readonly nowMs: number;
			readonly clockMs: number;
			readonly leaseUntilMs: number;
			latestNowMs: number;
		}
	>();

	function advanceAnchors(observedNowMs: number): void {
		for (const [key, anchor] of claimAnchors.entries()) {
			if (observedNowMs >= anchor.leaseUntilMs) {
				claimAnchors.delete(key);
				continue;
			}
			if (observedNowMs > anchor.latestNowMs) {
				anchor.latestNowMs = observedNowMs;
			}
		}
	}

	function resolveMarkSendingNowMs(
		key: string,
		explicitNowMs: number | undefined,
		clockNowMs: number,
	): number {
		if (explicitNowMs !== undefined) return explicitNowMs;
		const anchor = claimAnchors.get(key);
		if (anchor === undefined) return clockNowMs;
		const elapsedMs = Math.max(0, clockNowMs - anchor.clockMs);
		return Math.max(anchor.latestNowMs, anchor.nowMs + elapsedMs);
	}

	return {
		due: (nowMs, limit, abandonmentHorizonMs = OUTBOX_ABANDONMENT_HORIZON_MS) =>
			exec
				.transaction((tx) =>
					Effect.gen(function* () {
						advanceAnchors(nowMs);
						const cutoff = nowMs - abandonmentHorizonMs;
						// invariant(01-effect-v4-core-layers-protocol-store R25): Never expose another row for a target while any peer row on that target is sending, unknown, or holds a live lease.
						const rows = yield* tx.all<RawOutboxRow>(
							`SELECT seq,${t.key} AS key,target,effect,${t.payload} AS payload,priority,${t.createdAt} AS createdAt,attempts,probes,revision,${t.leaseUntil} AS leaseUntil,state,${t.nextAt} AS nextAt
							FROM ${t.name} o
							WHERE (
								o.state = 'sending'
								OR (o.${t.nextAt} IS NOT NULL AND o.${t.nextAt} <= ?)
								OR (o.state = 'pending' AND o.${t.createdAt} <= ?)
							)
								AND o.${t.leaseUntil} <= ?${targetFilter}${effectFilter}
								AND o.state IN ('pending','sending','unknown')
								AND NOT EXISTS (
									SELECT 1 FROM ${t.name} other
									WHERE other.target = o.target
										AND other.${t.key} != o.${t.key}
										AND other.state IN ('pending','sending','unknown')
										AND (
											other.${t.leaseUntil} > ?
											OR (other.state IN ('sending','unknown') AND (o.state = 'pending' OR other.seq < o.seq))
											OR (o.state = 'pending' AND other.state = 'pending' AND (other.priority > o.priority OR (other.priority = o.priority AND other.seq < o.seq)))
										)
								)
							ORDER BY o.priority DESC, o.seq ASC
							LIMIT ?`,
							nowMs,
							cutoff,
							nowMs,
							...targetArgs,
							...(effects ?? []),
							nowMs,
							limit,
						);
						const decoded: OutboxItem<P>[] = [];
						for (const row of rows) {
							const parsed = yield* Effect.try({
								try: () => JSON.parse(row.payload) as unknown,
								catch: (cause) =>
									new OutboxError({
										code: "decode_failed",
										message: cause instanceof Error ? cause.message : String(cause),
										key: row.key,
										effect: row.effect,
									}),
							});
							const payload = yield* decodePayload(parsed);
							decoded.push({
								seq: row.seq,
								key: row.key,
								target: row.target,
								effect: row.effect,
								payload,
								priority: row.priority,
								createdAt: row.createdAt,
								attempts: row.attempts,
								probes: row.probes,
								revision: row.revision,
								leaseUntil: row.leaseUntil,
								state: row.state,
								nextAt: row.nextAt,
							});
						}
						return decoded;
					}),
				)
				.pipe(
					Effect.mapError((error) => (error instanceof OutboxError ? error : mapSqlError(error))),
				),

		claim: (item, nowMs, leaseUntilMs) =>
			Effect.gen(function* () {
				const clock = yield* Clock.Clock;
				const clockNow = clock.currentTimeMillisUnsafe();
				advanceAnchors(nowMs);
				const claimed = yield* exec
					.transaction((tx) =>
						tx
							.get<{ readonly key: string }>(
								`UPDATE ${t.name}
								SET revision = revision + 1, ${t.leaseUntil} = ?
								WHERE ${t.key} = ?
									AND revision = ?
									AND ${t.leaseUntil} <= ?
									AND state IN ('pending','sending','unknown')${targetFilter}
									AND NOT EXISTS (
										SELECT 1 FROM ${t.name} other
										WHERE other.target = ${t.name}.target
											AND other.${t.key} != ${t.name}.${t.key}
											AND other.state IN ('pending','sending','unknown')
											AND (
												other.${t.leaseUntil} > ?
												OR (other.state IN ('sending','unknown') AND (${t.name}.state = 'pending' OR other.seq < ${t.name}.seq))
												OR (${t.name}.state = 'pending' AND other.state = 'pending' AND (other.priority > ${t.name}.priority OR (other.priority = ${t.name}.priority AND other.seq < ${t.name}.seq)))
											)
									)
								RETURNING ${t.key} AS key`,
								leaseUntilMs,
								item.key,
								item.revision,
								nowMs,
								...targetArgs,
								nowMs,
							)
							.pipe(Effect.map(Option.isSome)),
					)
					.pipe(Effect.mapError((error) => mapSqlError(error, item.key)));
				if (claimed) {
					claimAnchors.set(item.key, {
						nowMs,
						clockMs: clockNow,
						leaseUntilMs,
						latestNowMs: nowMs,
					});
				}
				return claimed;
			}),

		markSending: (item, nowMs) =>
			Effect.gen(function* () {
				const clock = yield* Clock.Clock;
				const clockNow = clock.currentTimeMillisUnsafe();
				const effectiveNowMs = resolveMarkSendingNowMs(item.key, nowMs, clockNow);
				return yield* exec
					.transaction((tx) =>
						// invariant(01-effect-v4-core-layers-protocol-store R25): Persist state='sending' and increment attempts before invoking any non-idempotent external target only while this caller's lease is unexpired and no peer row on the same target is sending, unknown, leased, or ahead in queue order.
						tx
							.get<{ readonly key: string }>(
								`UPDATE ${t.name}
								SET state = 'sending', attempts = attempts + 1
								WHERE ${t.key} = ?
									AND revision = ?
									AND ${t.leaseUntil} > ?
									AND state IN ('pending','sending','unknown')${targetFilter}
									AND NOT EXISTS (
										SELECT 1 FROM ${t.name} other
										WHERE other.target = ${t.name}.target
											AND other.${t.key} != ${t.name}.${t.key}
											AND other.state IN ('pending','sending','unknown')
											AND (
												other.state IN ('sending','unknown')
												OR other.${t.leaseUntil} > ?
												OR (${t.name}.state = 'pending' AND other.state = 'pending' AND (other.priority > ${t.name}.priority OR (other.priority = ${t.name}.priority AND other.seq < ${t.name}.seq)))
											)
									)
								RETURNING ${t.key} AS key`,
								item.key,
								item.revision + 1,
								effectiveNowMs,
								...targetArgs,
								effectiveNowMs,
							)
							.pipe(Effect.map(Option.isSome)),
					)
					.pipe(Effect.mapError((error) => mapSqlError(error, item.key)));
			}),

		settle: (item, result, retryAtMs) =>
			exec
				.transaction((tx) =>
					Effect.gen(function* () {
						const resultJson = yield* canonicalJsonEffect(result).pipe(
							Effect.mapError(
								(error) =>
									new OutboxError({
										code: "invalid_bounds",
										message: error.message,
										key: item.key,
										effect: item.effect,
									}),
							),
						);
						const updated = yield* tx.get<{ readonly key: string }>(
							`UPDATE ${t.name}
							SET state = ?, ${t.result} = ?, ${t.nextAt} = ?, ${t.leaseUntil} = 0,
								probes = probes + CASE WHEN ? = 'pending' OR attempts > ? THEN 0 ELSE 1 END,
								revision = revision + 1
							WHERE ${t.key} = ? AND revision = ?${targetFilter}
							RETURNING ${t.key} AS key`,
							result.kind,
							resultJson,
							retryAtMs,
							item.state,
							item.attempts,
							item.key,
							item.revision + 1,
							...targetArgs,
						);
						if (Option.isSome(updated)) {
							claimAnchors.delete(item.key);
							return true;
						}
						const existing = yield* tx.get<{
							readonly state: string;
							readonly result: string | null;
							readonly nextAt: number | null;
							readonly leaseUntil: number;
							readonly revision: number;
						}>(
							`SELECT state, ${t.result} AS result, ${t.nextAt} AS nextAt, ${t.leaseUntil} AS leaseUntil, revision FROM ${t.name} WHERE ${t.key} = ?${targetFilter}`,
							item.key,
							...targetArgs,
						);
						if (Option.isSome(existing)) {
							const row = existing.value;
							const isTerminal =
								result.kind === "done" || result.kind === "failed" || result.kind === "abandoned";
							if (isTerminal && row.state === result.kind && row.result === resultJson) {
								claimAnchors.delete(item.key);
								return true;
							}
							if (
								!isTerminal &&
								row.state === result.kind &&
								row.result === resultJson &&
								row.revision === item.revision + 2 &&
								row.leaseUntil === 0 &&
								row.nextAt === retryAtMs
							) {
								claimAnchors.delete(item.key);
								return true;
							}
						}
						return false;
					}),
				)
				.pipe(
					Effect.mapError((error) =>
						error instanceof OutboxError ? error : mapSqlError(error, item.key),
					),
				),
	};
}

function validateDispatchConfig<P, R>(
	config: OutboxDispatchConfig<P, R>,
): Effect.Effect<
	{ readonly abandonmentHorizonMs: number; readonly maxAttempts: number },
	OutboxError
> {
	const abandonmentHorizonMs = config.abandonmentHorizonMs ?? OUTBOX_ABANDONMENT_HORIZON_MS;
	if (
		!Number.isSafeInteger(config.batch) ||
		config.batch < 1 ||
		!Number.isSafeInteger(config.leaseMs) ||
		config.leaseMs < 1 ||
		!Number.isSafeInteger(config.schedule.maxAttempts) ||
		config.schedule.maxAttempts < 1 ||
		!Number.isSafeInteger(abandonmentHorizonMs) ||
		abandonmentHorizonMs < 1
	) {
		return Effect.fail(
			new OutboxError({
				code: "invalid_bounds",
				message: "invalid outbox dispatch bounds",
			}),
		);
	}
	return Effect.succeed({
		abandonmentHorizonMs,
		maxAttempts: Math.min(OUTBOX_MAX_ATTEMPT_CEILING, config.schedule.maxAttempts),
	});
}

export function dispatchOutboxDue<P, R>(
	port: OutboxPortService<P, R>,
	config: OutboxDispatchConfig<P, R>,
): Effect.Effect<OutboxDispatchReport, OutboxError> {
	return Effect.gen(function* () {
		const { abandonmentHorizonMs, maxAttempts } = yield* validateDispatchConfig(config);
		const clock = yield* Clock.Clock;
		const now = () => clock.currentTimeMillisUnsafe();
		const dueItems = yield* port.due(now(), config.batch, abandonmentHorizonMs);

		let processed = 0;
		let done = 0;
		let failed = 0;
		let unknown = 0;
		let abandoned = 0;
		let skipped = 0;

		for (const item of dueItems) {
			const target = config.effects.get(item.effect);
			if (!target) {
				return yield* new OutboxError({
					code: "unregistered_effect",
					message: `unregistered outbox effect: ${item.effect}`,
					key: item.key,
					effect: item.effect,
				});
			}

			const claimNow = now();
			const claimed = yield* port.claim(item, claimNow, claimNow + config.leaseMs);
			if (!claimed) {
				skipped++;
				continue;
			}
			processed++;

			const deadline = item.createdAt + abandonmentHorizonMs;
			const isHorizonExceeded = () => now() >= deadline;
			const canSend = () => item.attempts < maxAttempts && !isHorizonExceeded();

			const computeRetryAt = (
				sentThisPass: boolean,
				retryAfterMs: number | undefined,
				forceImmediateAtHorizon = false,
			): Effect.Effect<number | null, OutboxError> =>
				Effect.gen(function* () {
					if (forceImmediateAtHorizon && isHorizonExceeded()) {
						return now();
					}
					const nextSendAttempts = item.attempts + (sentThisPass ? 1 : 0);
					const nextProbeAttempts =
						item.probes + (item.state !== "pending" && !sentThisPass ? 1 : 0);
					if (!sentThisPass && nextProbeAttempts >= maxAttempts) {
						return null;
					}
					const attempt = sentThisPass
						? Math.max(1, nextSendAttempts)
						: Math.max(1, nextProbeAttempts);
					const delayMs = yield* computeOutboxBackoff(
						config.schedule,
						{
							attempt,
							...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
						},
						config.random,
					);
					if (isHorizonExceeded()) {
						return forceImmediateAtHorizon ? now() : null;
					}
					return Math.min(now() + delayMs, deadline);
				});

			const itemOutcome = yield* Effect.uninterruptibleMask((restore) =>
				Effect.gen(function* () {
					let outcome: OutboxReconcileResult<R> = { kind: "absent" };
					let reconciledThisPass = false;
					let sentThisPass = false;

					if (item.state !== "pending" || !canSend()) {
						reconciledThisPass = true;
						const reconcileExit = yield* Effect.exit(restore(target.reconcile(item)));
						if (reconcileExit._tag === "Success") {
							outcome = reconcileExit.value;
						} else if (Cause.hasInterrupts(reconcileExit.cause)) {
							return yield* Effect.failCause(reconcileExit.cause);
						} else {
							outcome = { kind: "unknown", reason: Cause.pretty(reconcileExit.cause) };
						}
					}

					if (outcome.kind === "absent" && canSend()) {
						const marked = yield* port.markSending(item, now());
						if (!marked) {
							return { kind: "skipped" as const };
						}
						sentThisPass = true;
						const sendExit = yield* Effect.exit(restore(target.send(item)));
						if (sendExit._tag === "Success") {
							outcome = sendExit.value;
						} else if (Cause.hasInterrupts(sendExit.cause)) {
							// invariant(01-effect-v4-core-layers-protocol-store R25): Never abandon an interrupted send without first running reconciliation; record unknown and schedule immediate reconciliation if at/past the horizon.
							const interruptSettlement: OutboxSettlement<R> = {
								kind: "unknown",
								reason: "interrupted",
							};
							const retryAtMs = yield* computeRetryAt(true, undefined, true);
							yield* port.settle(item, interruptSettlement, retryAtMs);
							return yield* Effect.failCause(sendExit.cause);
						} else {
							outcome = { kind: "unknown", reason: Cause.pretty(sendExit.cause) };
						}
					}

					const mayAbandonAtHorizon = isHorizonExceeded() && reconciledThisPass && !sentThisPass;
					const exhaustedWhileAbsent = outcome.kind === "absent" && !mayAbandonAtHorizon;

					let settlement: OutboxSettlement<R>;
					if (outcome.kind === "absent") {
						settlement = mayAbandonAtHorizon
							? { kind: "abandoned", reason: "abandonment_horizon_exceeded" }
							: { kind: "unknown", reason: "attempts_exhausted_while_absent" };
					} else {
						// invariant(01-effect-v4-core-layers-protocol-store R25): Never abandon an unknown head; keep state='unknown' blocking its target until reconciliation proves present, absent, or permanently failed.
						settlement = outcome;
					}

					const retryAtMs =
						settlement.kind === "unknown"
							? mayAbandonAtHorizon || exhaustedWhileAbsent
								? null
								: yield* computeRetryAt(sentThisPass, settlement.retryAfterMs, sentThisPass)
							: null;

					// invariant(01-effect-v4-core-layers-protocol-store R25): Persist post-call settlement uninterruptibly and honor revision CAS outcome so receipts are neither dropped on interrupt nor miscounted on conflict.
					const settled = yield* port.settle(item, settlement, retryAtMs);
					if (!settled) return { kind: "skipped" as const };
					return { kind: settlement.kind };
				}),
			);

			switch (itemOutcome.kind) {
				case "done":
					done++;
					break;
				case "failed":
					failed++;
					break;
				case "unknown":
					unknown++;
					break;
				case "abandoned":
					abandoned++;
					break;
				case "skipped":
					skipped++;
					break;
			}
		}

		return { processed, done, failed, unknown, abandoned, skipped };
	});
}

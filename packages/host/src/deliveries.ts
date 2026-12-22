import { canonicalJson } from "@hudson/protocol/canonical";
import { derivedKey, hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HostCallError, type HostStoreError } from "./errors.ts";
import type { HostStoreWorkerService } from "./store.ts";

type DeliveryKind = "input" | "wake" | "message" | "write" | "signal" | "answer" | "abort";
type DeliveryState = "received" | "held" | "pending" | "handed" | "settled" | "withdrawn";

export interface DeliveryRow {
	readonly seq: number;
	readonly delivery_id: string;
	readonly thread_id: string;
	readonly request_id: string;
	readonly request_digest: string;
	readonly kind: DeliveryKind;
	readonly state: DeliveryState;
	readonly hold_reason: string | null;
	readonly priority: number;
	readonly interactive: number;
	readonly sender_json: string;
	readonly payload_json: string;
	readonly runner_instance_id: string | null;
	readonly placement_epoch: number;
	readonly result_json: string | null;
	readonly received_ms: number;
	readonly handed_ms: number | null;
	readonly settled_ms: number | null;
	readonly updated_ms: number;
}

interface AdmitDeliveryInput {
	readonly threadId: string;
	readonly requestId: string;
	readonly kind: DeliveryKind;
	readonly sender: Readonly<Record<string, unknown>>;
	readonly payload: unknown;
	readonly placementEpoch: number;
	readonly priority?: number;
	readonly interactive?: boolean;
	readonly holdReason?: string;
	readonly allowMigratingIn?: boolean;
	readonly kvWrites?: readonly {
		readonly key: string;
		readonly valueJson: string;
	}[];
}

interface AdmitDeliveryResult {
	readonly duplicate: boolean;
	readonly delivery: DeliveryRow;
}

export interface DeliveryLedgerService {
	readonly admit: (
		input: AdmitDeliveryInput,
	) => Effect.Effect<AdmitDeliveryResult, HostCallError | HostStoreError>;
	readonly admitWake: (input: {
		readonly threadId: string;
		readonly causeDomain: string;
		readonly causeParts: readonly string[];
		readonly payload: unknown;
		readonly placementEpoch: number;
		readonly priority?: number;
	}) => Effect.Effect<AdmitDeliveryResult, HostCallError | HostStoreError>;
	readonly claimPendingForRunner: (input: {
		readonly threadId: string;
		readonly runnerInstanceId: string;
		readonly placementEpoch: number;
		readonly limit?: number;
	}) => Effect.Effect<readonly DeliveryRow[], HostStoreError>;
	readonly settle: (input: {
		readonly deliveryId: string;
		readonly runnerInstanceId: string;
		readonly result: unknown;
	}) => Effect.Effect<boolean, HostStoreError>;
	readonly withdraw: (input: {
		readonly threadId: string;
		readonly requestId: string;
		readonly reason?: string;
	}) => Effect.Effect<boolean, HostStoreError>;
	readonly holdPendingForThread: (
		threadId: string,
		holdReason: string,
	) => Effect.Effect<number, HostStoreError>;
	readonly releaseHeldForThread: (
		threadId: string,
		holdReason?: string,
	) => Effect.Effect<number, HostStoreError>;
	readonly reclaimHandedForRunner: (
		runnerInstanceId: string,
	) => Effect.Effect<number, HostStoreError>;
	readonly reclaimOrphanedHanded: () => Effect.Effect<number, HostStoreError>;
	readonly listForThread: (
		threadId: string,
		options?: {
			readonly states?: readonly DeliveryState[];
			readonly afterSeq?: number;
			readonly limit?: number;
		},
	) => Effect.Effect<readonly DeliveryRow[], HostStoreError>;
	readonly highWaterSeq: (threadId: string) => Effect.Effect<number, HostStoreError>;
	readonly awaitSettled: (
		deliveryId: string,
		threadId: string,
		maxWaitMs?: number,
	) => Effect.Effect<void, HostStoreError>;
}

const utf8Encoder = new TextEncoder();

export function deriveWakeDeliveryKey(
	threadId: string,
	causeDomain: string,
	...causeParts: readonly string[]
): string {
	return `wake_${derivedKey("hudson/wake-delivery/v1", threadId, causeDomain, ...causeParts)}`;
}

function computeDeliveryDigest(input: {
	readonly threadId: string;
	readonly kind: DeliveryKind;
	readonly sender: Readonly<Record<string, unknown>>;
	readonly payload: unknown;
}): string {
	const canonical = canonicalJson({
		threadId: input.threadId,
		kind: input.kind,
		sender: input.sender,
		payload: input.payload,
	});
	return hexEncode(sha256(utf8Encoder.encode(canonical)));
}

export function admitDeliverySync(
	tx: SqliteSyncTx,
	input: AdmitDeliveryInput,
	nowMs: number,
): AdmitDeliveryResult {
	const digest = computeDeliveryDigest({
		threadId: input.threadId,
		kind: input.kind,
		sender: input.sender,
		payload: input.payload,
	});

	const existing = tx.get<DeliveryRow>(
		"SELECT * FROM deliveries WHERE thread_id = ? AND request_id = ?",
		input.threadId,
		input.requestId,
	);

	// invariant(AD-21/P1-7): commit event dedup markers inside the same SQLite transaction as delivery admission so a crash or storage error cannot split them.
	const writeKv = () => {
		for (const entry of input.kvWrites ?? [])
			tx.run(
				`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
				 ON CONFLICT(key) DO UPDATE SET
				   value_json = excluded.value_json,
				   revision = kv.revision + 1,
				   updated_ms = excluded.updated_ms`,
				entry.key,
				entry.valueJson,
				nowMs,
			);
	};

	if (existing) {
		if (existing.request_digest !== digest) {
			throw new HostCallError({
				code: "idempotency_conflict",
				message: `Delivery requestId ${input.requestId} on thread ${input.threadId} conflicts with prior payload digest`,
			});
		}
		writeKv();
		return { duplicate: true, delivery: existing } as const;
	}

	const thread = tx.get<{
		readonly placement_state: string;
		readonly placement_epoch: number;
	}>("SELECT placement_state, placement_epoch FROM threads WHERE thread_id = ?", input.threadId);
	if (!thread) {
		throw new HostCallError({
			code: "unknown_thread",
			message: `Thread ${input.threadId} does not exist on this host`,
		});
	}

	const placement = tx.get<{
		readonly state: string;
		readonly placement_epoch: number;
	}>("SELECT state, placement_epoch FROM placements WHERE thread_id = ?", input.threadId);

	// invariant(AD-21/M11): fence delivery admission against live placement state and exact placement_epoch inside the write transaction.
	if (
		input.placementEpoch !== thread.placement_epoch ||
		(placement !== undefined && input.placementEpoch !== placement.placement_epoch)
	) {
		throw new HostCallError({
			code: "stale_owner",
			message: `Stale placement epoch for thread ${input.threadId}: supplied ${input.placementEpoch}, live ${thread.placement_epoch}`,
		});
	}

	let state: DeliveryState = "pending";
	let holdReason: string | null = null;
	if (thread.placement_state === "here") {
		if (placement !== undefined && placement.state !== "settled") {
			throw new HostCallError({
				code: "stale_owner",
				message: `Thread ${input.threadId} placement state is ${placement.state}, not settled`,
			});
		}
		if (input.holdReason !== undefined) {
			state = "held";
			holdReason = input.holdReason;
		}
	} else if (thread.placement_state === "migrating_out") {
		if (
			tx.get(
				"SELECT 1 FROM host_mission_moves WHERE thread=? AND state IN ('preparing','sending')",
				input.threadId,
			)
		)
			throw new HostCallError({
				code: "stale_owner",
				message: "Mission placement is transferring. Retry at its current host.",
			});
		state = "held";
		holdReason = input.holdReason ?? "migration";
	} else if (thread.placement_state === "migrating_in" && input.allowMigratingIn === true) {
		state = input.holdReason !== undefined ? "held" : "pending";
		holdReason = input.holdReason ?? null;
	} else {
		throw new HostCallError({
			code: "stale_owner",
			message: `Thread ${input.threadId} is not accepting deliveries in placement_state=${thread.placement_state}`,
		});
	}

	const deliveryId = `dlv_${derivedKey("hudson/delivery/v1", input.threadId, input.requestId)}`;
	const senderJson = canonicalJson(input.sender);
	const payloadJson = canonicalJson(input.payload);
	const effectiveEpoch = thread.placement_epoch;

	tx.run(
		`INSERT INTO deliveries(
							delivery_id, thread_id, request_id, request_digest, kind, state, hold_reason,
							priority, interactive, sender_json, payload_json, placement_epoch, received_ms, updated_ms
						) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		deliveryId,
		input.threadId,
		input.requestId,
		digest,
		input.kind,
		state,
		holdReason,
		input.priority ?? (input.interactive ? 10 : 0),
		input.interactive ? 1 : 0,
		senderJson,
		payloadJson,
		effectiveEpoch,
		nowMs,
		nowMs,
	);

	writeKv();

	const inserted = tx.get<DeliveryRow>(
		"SELECT * FROM deliveries WHERE delivery_id = ?",
		deliveryId,
	);
	if (!inserted) {
		throw new HostCallError({
			code: "unavailable",
			message: `Inserted delivery ${deliveryId} could not be read back`,
		});
	}
	return { duplicate: false, delivery: inserted } as const;
}
export function makeDeliveryLedger(
	store: HostStoreWorkerService,
	options?: { readonly onPending?: () => void },
): DeliveryLedgerService {
	const admit: DeliveryLedgerService["admit"] = (input) =>
		store
			.write((tx, nowMs) => admitDeliverySync(tx, input, nowMs), {
				priority: input.interactive ? "priority" : "normal",
			})
			.pipe(
				Effect.catchTag(
					"HostStoreError",
					(err): Effect.Effect<AdmitDeliveryResult, HostCallError | HostStoreError> =>
						err.cause instanceof HostCallError ? Effect.fail(err.cause) : Effect.fail(err),
				),
			);

	const admitWake: DeliveryLedgerService["admitWake"] = (input) => {
		const requestId = deriveWakeDeliveryKey(input.threadId, input.causeDomain, ...input.causeParts);
		return admit({
			threadId: input.threadId,
			requestId,
			kind: "wake",
			sender: { type: "scheduler", id: input.causeDomain },
			payload: input.payload,
			placementEpoch: input.placementEpoch,
			...(input.priority !== undefined ? { priority: input.priority } : {}),
		});
	};

	const claimPendingForRunner: DeliveryLedgerService["claimPendingForRunner"] = (input) =>
		store.write(
			(tx, nowMs) => {
				// invariant(P2-3/M11): require runner_instance_id to be active for thread_id inside the claim transaction so an exited or unknown runner cannot strand deliveries in handed state.
				const activeRunner = tx.get<{ readonly runner_instance_id: string }>(
					`SELECT runner_instance_id FROM runners
					 WHERE runner_instance_id = ? AND thread_id = ? AND state IN ('spawning', 'connected', 'detached')`,
					input.runnerInstanceId,
					input.threadId,
				);
				if (!activeRunner) {
					return [];
				}
				const limit = Math.max(1, input.limit ?? 16);
				const rows = tx.all<DeliveryRow>(
					`SELECT * FROM deliveries
					 WHERE thread_id = ? AND state = 'pending' AND placement_epoch <= ?
					 ORDER BY seq ASC
					 LIMIT ?`,
					input.threadId,
					input.placementEpoch,
					limit,
				);
				const claimed: DeliveryRow[] = [];
				for (const row of rows) {
					const res = tx.run(
						`UPDATE deliveries
						 SET state = 'handed', runner_instance_id = ?, handed_ms = ?, updated_ms = ?
						 WHERE seq = ? AND state = 'pending'`,
						input.runnerInstanceId,
						nowMs,
						nowMs,
						row.seq,
					);
					if (res.changes > 0) {
						claimed.push({
							...row,
							state: "handed",
							runner_instance_id: input.runnerInstanceId,
							handed_ms: nowMs,
							updated_ms: nowMs,
						});
					}
				}
				return claimed;
			},
			{ priority: "priority" },
		);

	const settledWaiters = new Map<
		string,
		{ readonly threadId: string; readonly waiters: Set<Deferred.Deferred<void>> }
	>();
	const wakeWaiters = (waiters: readonly Deferred.Deferred<void>[]) =>
		waiters.length === 0
			? Effect.void
			: Effect.forEach(waiters, (waiter) => Deferred.succeed(waiter, undefined), { discard: true });
	const wakeDelivery = (deliveryId: string) =>
		Effect.suspend(() => {
			const entry = settledWaiters.get(deliveryId);
			if (!entry) return Effect.void;
			settledWaiters.delete(deliveryId);
			return wakeWaiters([...entry.waiters]);
		});
	const wakeThreadWaiters = (threadId: string) =>
		Effect.suspend(() => {
			const waiters: Deferred.Deferred<void>[] = [];
			for (const [deliveryId, entry] of [...settledWaiters.entries()]) {
				if (entry.threadId !== threadId) continue;
				settledWaiters.delete(deliveryId);
				waiters.push(...entry.waiters);
			}
			return wakeWaiters(waiters);
		});

	const settle: DeliveryLedgerService["settle"] = (input) =>
		store
			.write((tx, nowMs) => {
				const res = tx.run(
					`UPDATE deliveries
				 SET state = 'settled', result_json = ?, settled_ms = ?, updated_ms = ?
				 WHERE delivery_id = ? AND runner_instance_id = ? AND state = 'handed'`,
					canonicalJson(input.result),
					nowMs,
					nowMs,
					input.deliveryId,
					input.runnerInstanceId,
				);
				return res.changes > 0;
			})
			.pipe(Effect.tap((settled) => (settled ? wakeDelivery(input.deliveryId) : Effect.void)));

	const withdraw: DeliveryLedgerService["withdraw"] = (input) =>
		store
			.write((tx, nowMs) => {
				const res = tx.run(
					`UPDATE deliveries
				 SET state = 'withdrawn', result_json = ?, updated_ms = ?
				 WHERE thread_id = ? AND request_id = ? AND state IN ('received', 'held', 'pending')`,
					canonicalJson({ withdrawn: true, reason: input.reason ?? "user" }),
					nowMs,
					input.threadId,
					input.requestId,
				);
				return res.changes > 0;
			})
			.pipe(Effect.tap((changed) => (changed ? wakeThreadWaiters(input.threadId) : Effect.void)));

	const holdPendingForThread: DeliveryLedgerService["holdPendingForThread"] = (
		threadId,
		holdReason,
	) =>
		store
			.write((tx, nowMs) => {
				const res = tx.run(
					`UPDATE deliveries
				 SET state = 'held', hold_reason = ?, updated_ms = ?
				 WHERE thread_id = ? AND state IN ('received', 'pending')`,
					holdReason,
					nowMs,
					threadId,
				);
				return res.changes;
			})
			.pipe(Effect.tap((count) => (count > 0 ? wakeThreadWaiters(threadId) : Effect.void)));

	const releaseHeldForThread: DeliveryLedgerService["releaseHeldForThread"] = (
		threadId,
		holdReason,
	) =>
		store
			.write((tx, nowMs) => {
				if (holdReason !== undefined) {
					const res = tx.run(
						`UPDATE deliveries
						 SET state = 'pending', hold_reason = NULL, updated_ms = ?
						 WHERE thread_id = ? AND state = 'held' AND hold_reason = ?`,
						nowMs,
						threadId,
						holdReason,
					);
					return res.changes;
				}
				const res = tx.run(
					`UPDATE deliveries
					 SET state = 'pending', hold_reason = NULL, updated_ms = ?
					 WHERE thread_id = ? AND state = 'held'`,
					nowMs,
					threadId,
				);
				return res.changes;
			})
			.pipe(
				Effect.tap((changes) =>
					Effect.sync(() => {
						if (changes > 0) options?.onPending?.();
					}),
				),
			);

	const reclaimHandedForRunner: DeliveryLedgerService["reclaimHandedForRunner"] = (
		runnerInstanceId,
	) =>
		store
			.write(
				(tx, nowMs) => {
					// invariant(M11/runners): return all handed deliveries for a disappeared runner instance back to pending in original seq order.
					const res = tx.run(
						`UPDATE deliveries
						 SET state = 'pending', runner_instance_id = NULL, handed_ms = NULL, updated_ms = ?
						 WHERE runner_instance_id = ? AND state = 'handed'`,
						nowMs,
						runnerInstanceId,
					);
					return res.changes;
				},
				{ priority: "priority" },
			)
			.pipe(
				Effect.tap((changes) =>
					Effect.sync(() => {
						if (changes > 0) options?.onPending?.();
					}),
				),
			);

	const reclaimOrphanedHanded: DeliveryLedgerService["reclaimOrphanedHanded"] = () =>
		store
			.read((tx) => tx.get("SELECT 1 FROM deliveries WHERE state = 'handed' LIMIT 1") !== undefined)
			.pipe(
				Effect.flatMap((hasHanded) =>
					hasHanded
						? store.write(
								(tx, nowMs) => {
									// invariant(P2-3/M11): reclaim any handed deliveries whose owning runner is missing, draining, or exited.
									const res = tx.run(
										`UPDATE deliveries
										 SET state = 'pending', runner_instance_id = NULL, handed_ms = NULL, updated_ms = ?
										 WHERE state = 'handed'
										   AND (
										     runner_instance_id IS NULL
										     OR NOT EXISTS (
										       SELECT 1 FROM runners r
										       WHERE r.runner_instance_id = deliveries.runner_instance_id
										         AND r.state IN ('spawning', 'connected', 'detached')
										     )
										   )`,
										nowMs,
									);
									return res.changes;
								},
								{ priority: "priority" },
							)
						: Effect.succeed(0),
				),
				Effect.tap((changes) =>
					Effect.sync(() => {
						if (changes > 0) options?.onPending?.();
					}),
				),
			);

	const listForThread: DeliveryLedgerService["listForThread"] = (threadId, options) =>
		store.read((tx) => {
			const afterSeq = options?.afterSeq ?? 0;
			const limit = Math.max(1, options?.limit ?? 100);
			if (options?.states && options.states.length > 0) {
				const placeholders = options.states.map(() => "?").join(", ");
				return tx.all<DeliveryRow>(
					`SELECT * FROM deliveries
					 WHERE thread_id = ? AND seq > ? AND state IN (${placeholders})
					 ORDER BY seq ASC
					 LIMIT ?`,
					threadId,
					afterSeq,
					...options.states,
					limit,
				);
			}
			return tx.all<DeliveryRow>(
				`SELECT * FROM deliveries
				 WHERE thread_id = ? AND seq > ?
				 ORDER BY seq ASC
				 LIMIT ?`,
				threadId,
				afterSeq,
				limit,
			);
		});

	const highWaterSeq: DeliveryLedgerService["highWaterSeq"] = (threadId) =>
		store.read((tx) => {
			const row = tx.get<{ readonly max_seq: number | null }>(
				"SELECT MAX(seq) AS max_seq FROM deliveries WHERE thread_id = ?",
				threadId,
			);
			return row?.max_seq ?? 0;
		});

	const awaitSettled: DeliveryLedgerService["awaitSettled"] = (
		deliveryId,
		threadId,
		maxWaitMs = 5_000,
	) =>
		Effect.gen(function* () {
			const deferred = yield* Deferred.make<void>();
			let entry = settledWaiters.get(deliveryId);
			if (!entry) {
				entry = { threadId, waiters: new Set() };
				settledWaiters.set(deliveryId, entry);
			}
			entry.waiters.add(deferred);
			const unregister = Effect.sync(() => {
				const current = settledWaiters.get(deliveryId);
				if (!current) return;
				current.waiters.delete(deferred);
				if (current.waiters.size === 0) settledWaiters.delete(deliveryId);
			});
			return yield* Effect.gen(function* () {
				const row = yield* store.read((tx) =>
					tx.get<{ readonly state: DeliveryState }>(
						"SELECT state FROM deliveries WHERE delivery_id = ?",
						deliveryId,
					),
				);
				if (!row || (row.state !== "pending" && row.state !== "handed")) return;
				yield* Deferred.await(deferred).pipe(
					Effect.timeoutOption(Duration.millis(maxWaitMs)),
					Effect.asVoid,
				);
			}).pipe(Effect.ensuring(unregister));
		});

	return {
		admit,
		admitWake,
		claimPendingForRunner,
		settle,
		withdraw,
		holdPendingForThread,
		releaseHeldForThread,
		reclaimHandedForRunner,
		reclaimOrphanedHanded,
		listForThread,
		highWaterSeq,
		awaitSettled,
	};
}

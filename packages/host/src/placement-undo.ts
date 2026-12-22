import { canonicalJson } from "@hudson/protocol/canonical";
import {
	PLACEMENT_UNDO_WINDOW_MS,
	type ThreadPlacementTarget,
	type ThreadPlaceWithUndoResult,
	type ThreadUndoPlacementResult,
} from "@hudson/protocol/ssp/placement";
import { mintUuidv7Sync } from "@hudson/shared/identity";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "./call-support.ts";
import { HostCallError } from "./errors.ts";
import type { ChannelPublisherService } from "./session.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "./store.ts";

const PLACEMENT_UNDO_TTL_MS = PLACEMENT_UNDO_WINDOW_MS;
const PLACEMENT_UNDO_KV_PREFIX = "placement_undo:";
const THREAD_PLACEMENT_KV_PREFIX = "thread_placement:";

interface PlacementUndoRecord {
	readonly undoToken: string;
	readonly threadId: string;
	readonly previousPlacement: ThreadPlacementTarget;
	readonly nextPlacement: ThreadPlacementTarget;
	readonly previousLifecycle: "live" | "archived";
	readonly nextLifecycle: "live" | "archived";
	readonly previousWarpId: string | null;
	readonly nextWarpId: string | null;
	readonly previousPinOrderKey: string | null;
	readonly nextPinOrderKey: string | null;
	readonly createdAtMs: number;
	readonly expiresAtMs: number;
	readonly consumedAtMs: number | null;
}

interface ThreadRowSnapshot {
	readonly thread_id: string;
	readonly kind: string;
	readonly lifecycle: string;
	readonly placement_state: string;
	readonly project_id: string | null;
	readonly pin_order_key: string | null;
	readonly summary_json: string;
}

function parseSummaryRecord(summaryJson: string): Record<string, unknown> {
	try {
		return asRecord(JSON.parse(summaryJson));
	} catch {
		return {};
	}
}

function resolveCurrentPlacement(
	tx: SqliteReadSyncTx,
	row: ThreadRowSnapshot,
): ThreadPlacementTarget {
	if (row.lifecycle === "archived") return "retired";
	const stored = tx.get<{ readonly value_json: string }>(
		"SELECT value_json FROM kv WHERE key = ?",
		`${THREAD_PLACEMENT_KV_PREFIX}${row.thread_id}`,
	);
	if (stored) {
		try {
			const parsed = asRecord(JSON.parse(stored.value_json));
			if (
				parsed.placement === "active" ||
				parsed.placement === "backlog" ||
				parsed.placement === "retired"
			) {
				return parsed.placement;
			}
		} catch {}
	}
	const summary = parseSummaryRecord(row.summary_json);
	if (summary.sidebarPlacement === "backlog") return "backlog";
	return "active";
}

function hasBlockingWork(tx: SqliteReadSyncTx, threadId: string): string | null {
	const handed = tx.get<{ readonly delivery_id: string }>(
		"SELECT delivery_id FROM deliveries WHERE thread_id = ? AND state = 'handed' LIMIT 1",
		threadId,
	);
	if (handed) return "Cannot move a thread with an active running turn.";
	const interactionsRow = tx.get<{ readonly value_json: string }>(
		"SELECT value_json FROM kv WHERE key = ?",
		`interactions:${threadId}`,
	);
	if (interactionsRow) {
		try {
			const parsed = asRecord(JSON.parse(interactionsRow.value_json));
			for (const entry of Object.values(parsed)) {
				if (asRecord(entry).status === "open") {
					return "Cannot move a thread with open approvals or questions.";
				}
			}
		} catch {}
	}
	return null;
}

function pruneExpiredUndoTokens(tx: SqliteSyncTx, nowMs: number): void {
	const [lo, hi] = kvPrefixBounds(PLACEMENT_UNDO_KV_PREFIX);
	const rows = tx.all<{ readonly key: string; readonly value_json: string }>(
		"SELECT key, value_json FROM kv WHERE key >= ? AND key < ?",
		lo,
		hi,
	);
	for (const row of rows) {
		try {
			const record = asRecord(JSON.parse(row.value_json));
			const expiresAtMs = typeof record.expiresAtMs === "number" ? record.expiresAtMs : 0;
			if (expiresAtMs <= nowMs) {
				tx.run("DELETE FROM kv WHERE key = ?", row.key);
			}
		} catch {
			tx.run("DELETE FROM kv WHERE key = ?", row.key);
		}
	}
}

function applyThreadPlacementTx(
	tx: SqliteSyncTx,
	threadId: string,
	placement: ThreadPlacementTarget,
	lifecycle: "live" | "archived",
	warpId: string | null,
	pinOrderKey: string | null,
	summaryJson: string,
	nowMs: number,
): void {
	const summary = parseSummaryRecord(summaryJson);
	summary.sidebarPlacement = placement;
	tx.run(
		"UPDATE threads SET lifecycle = ?, project_id = ?, pin_order_key = ?, summary_json = ?, summary_rev = summary_rev + 1, updated_ms = ? WHERE thread_id = ?",
		lifecycle,
		warpId,
		pinOrderKey,
		canonicalJson(summary),
		nowMs,
		threadId,
	);
	tx.run(
		"INSERT INTO kv(key, value_json, revision, updated_ms) VALUES (?, ?, 1, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms",
		`${THREAD_PLACEMENT_KV_PREFIX}${threadId}`,
		canonicalJson({ placement, warpId, pinOrderKey, updatedAtMs: nowMs }),
		nowMs,
	);
}

export function placeThreadWithUndo(
	deps: {
		readonly store: HostStoreWorkerService;
		readonly publisher: ChannelPublisherService;
		readonly nowMs: number;
	},
	input: {
		readonly threadId: string;
		readonly target: ThreadPlacementTarget;
		readonly warpId?: string | null | undefined;
		readonly pinOrderKey?: string | null | undefined;
		readonly token?: string | undefined;
	},
): Effect.Effect<ThreadPlaceWithUndoResult, HostCallError> {
	return Effect.gen(function* () {
		const undoToken = input.token ?? mintUuidv7Sync();
		const expiresAtMs = deps.nowMs + PLACEMENT_UNDO_TTL_MS;
		const outcome = yield* deps.store
			.write((tx, txNowMs) => {
				const nowMs = Math.max(deps.nowMs, txNowMs);
				pruneExpiredUndoTokens(tx, nowMs);
				const row = tx.get<ThreadRowSnapshot>(
					"SELECT thread_id, kind, lifecycle, placement_state, project_id, pin_order_key, summary_json FROM threads WHERE thread_id = ? AND lifecycle != 'deleted'",
					input.threadId,
				);
				if (!row) {
					throw new HostCallError({
						code: "unknown_thread",
						message: `Thread ${input.threadId} not found`,
					});
				}
				if (row.placement_state !== "here") {
					throw new HostCallError({
						code: "fenced",
						message: `Thread ${input.threadId} is in placement_state '${row.placement_state}'`,
					});
				}
				if (row.kind === "chief" && input.target !== "active") {
					throw new HostCallError({
						code: "invalid",
						message: "Chief thread cannot be moved to backlog or retired.",
					});
				}
				if (input.target !== "active") {
					const blocking = hasBlockingWork(tx, input.threadId);
					if (blocking !== null) {
						throw new HostCallError({ code: "conflict", message: blocking });
					}
				}
				const existingToken = tx.get<{ readonly value_json: string }>(
					"SELECT value_json FROM kv WHERE key = ?",
					`${PLACEMENT_UNDO_KV_PREFIX}${undoToken}`,
				);
				if (existingToken) {
					throw new HostCallError({
						code: "conflict",
						message: "Placement undo token already exists.",
					});
				}
				const previousPlacement = resolveCurrentPlacement(tx, row);
				const previousLifecycle: "live" | "archived" =
					row.lifecycle === "archived" ? "archived" : "live";
				const nextLifecycle: "live" | "archived" = input.target === "retired" ? "archived" : "live";
				const nextWarpId = input.warpId === undefined ? row.project_id : input.warpId;
				const nextPinOrderKey =
					input.pinOrderKey === undefined ? row.pin_order_key : input.pinOrderKey;
				const record: PlacementUndoRecord = {
					undoToken,
					threadId: input.threadId,
					previousPlacement,
					nextPlacement: input.target,
					previousLifecycle,
					nextLifecycle,
					previousWarpId: row.project_id,
					nextWarpId,
					previousPinOrderKey: row.pin_order_key,
					nextPinOrderKey,
					createdAtMs: nowMs,
					expiresAtMs: nowMs + PLACEMENT_UNDO_TTL_MS,
					consumedAtMs: null,
				};
				applyThreadPlacementTx(
					tx,
					input.threadId,
					input.target,
					nextLifecycle,
					nextWarpId,
					nextPinOrderKey,
					row.summary_json,
					nowMs,
				);
				tx.run(
					"INSERT INTO kv(key, value_json, revision, updated_ms) VALUES (?, ?, 1, ?)",
					`${PLACEMENT_UNDO_KV_PREFIX}${undoToken}`,
					canonicalJson(record),
					nowMs,
				);
				return record;
			})
			.pipe(
				Effect.catchTag("HostStoreError", (err) =>
					Effect.fail(err.cause instanceof HostCallError ? err.cause : mapStoreErr(err)),
				),
			);
		deps.publisher.publish(
			"host:threads",
			{
				kind: "thread.placed",
				threadId: outcome.threadId,
				placement: outcome.nextPlacement,
				lifecycle: outcome.nextLifecycle,
				undoToken: outcome.undoToken,
			},
			{ nowMs: deps.nowMs },
		);
		return {
			threadId: outcome.threadId,
			placement: outcome.nextPlacement,
			previousPlacement: outcome.previousPlacement,
			lifecycle: outcome.nextLifecycle,
			warpId: outcome.nextWarpId,
			pinOrderKey: outcome.nextPinOrderKey,
			undoToken: outcome.undoToken,
			expiresAtMs: outcome.expiresAtMs || expiresAtMs,
			windowMs: PLACEMENT_UNDO_TTL_MS,
		};
	});
}

export function undoThreadPlacement(
	deps: {
		readonly store: HostStoreWorkerService;
		readonly publisher: ChannelPublisherService;
		readonly nowMs: number;
	},
	input: { readonly undoToken: string },
): Effect.Effect<ThreadUndoPlacementResult, HostCallError> {
	return Effect.gen(function* () {
		const restored = yield* deps.store
			.write((tx, txNowMs) => {
				const nowMs = Math.max(deps.nowMs, txNowMs);
				const kvKey = `${PLACEMENT_UNDO_KV_PREFIX}${input.undoToken}`;
				const tokenRow = tx.get<{ readonly value_json: string }>(
					"SELECT value_json FROM kv WHERE key = ?",
					kvKey,
				);
				if (!tokenRow) {
					throw new HostCallError({
						code: "not_found",
						message: "Placement undo token was not found or has expired.",
					});
				}
				const record = JSON.parse(tokenRow.value_json) as PlacementUndoRecord;
				if (record.consumedAtMs !== null) {
					throw new HostCallError({
						code: "conflict",
						message: "Placement undo token has already been used.",
					});
				}
				if (nowMs > record.expiresAtMs) {
					tx.run("DELETE FROM kv WHERE key = ?", kvKey);
					throw new HostCallError({
						code: "conflict",
						message: "Placement undo window (5 minutes) has expired.",
					});
				}
				const [lo, hi] = kvPrefixBounds(PLACEMENT_UNDO_KV_PREFIX);
				const siblingTokens = tx.all<{ readonly value_json: string }>(
					"SELECT value_json FROM kv WHERE key >= ? AND key < ?",
					lo,
					hi,
				);
				for (const sibling of siblingTokens) {
					const parsed = JSON.parse(sibling.value_json) as PlacementUndoRecord;
					if (
						parsed.threadId === record.threadId &&
						parsed.undoToken !== record.undoToken &&
						parsed.consumedAtMs === null &&
						parsed.expiresAtMs > nowMs &&
						parsed.createdAtMs > record.createdAtMs
					) {
						throw new HostCallError({
							code: "conflict",
							message: "Undo the newer move on this thread first.",
						});
					}
				}
				const row = tx.get<ThreadRowSnapshot>(
					"SELECT thread_id, kind, lifecycle, placement_state, project_id, pin_order_key, summary_json FROM threads WHERE thread_id = ? AND lifecycle != 'deleted'",
					record.threadId,
				);
				if (!row) {
					throw new HostCallError({
						code: "unknown_thread",
						message: `Thread ${record.threadId} not found`,
					});
				}
				if (row.placement_state !== "here") {
					throw new HostCallError({
						code: "fenced",
						message: `Thread ${record.threadId} is in placement_state '${row.placement_state}'`,
					});
				}
				applyThreadPlacementTx(
					tx,
					record.threadId,
					record.previousPlacement,
					record.previousLifecycle,
					record.previousWarpId,
					record.previousPinOrderKey,
					row.summary_json,
					nowMs,
				);
				tx.run(
					"UPDATE kv SET value_json = ?, revision = revision + 1, updated_ms = ? WHERE key = ?",
					canonicalJson({ ...record, consumedAtMs: nowMs }),
					nowMs,
					kvKey,
				);
				return record;
			})
			.pipe(
				Effect.catchTag("HostStoreError", (err) =>
					Effect.fail(err.cause instanceof HostCallError ? err.cause : mapStoreErr(err)),
				),
			);
		deps.publisher.publish(
			"host:threads",
			{
				kind: "thread.placement_undone",
				threadId: restored.threadId,
				placement: restored.previousPlacement,
				lifecycle: restored.previousLifecycle,
				undoToken: restored.undoToken,
			},
			{ nowMs: deps.nowMs },
		);
		return {
			threadId: restored.threadId,
			restoredPlacement: restored.previousPlacement,
			lifecycle: restored.previousLifecycle,
			warpId: restored.previousWarpId,
			pinOrderKey: restored.previousPinOrderKey,
			undoToken: restored.undoToken,
		};
	});
}

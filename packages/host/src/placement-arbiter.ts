import {
	type ArbiterOp,
	type ArbiterState,
	ArbiterStateSchema,
	type ArbiterTransitionResult,
	applyArbiterOp,
	type PlacementRow,
} from "@hudson/protocol/arbiter";
import { canonicalJson } from "@hudson/protocol/canonical";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { kvPrefixBounds } from "./store.ts";

export const TELEPORT_MOVE_DEADLINE_MS = 300_000;

export interface PlacementArbiterSeed {
	readonly accountId: string;
	readonly threadId: string;
	readonly hostId: string;
	readonly epoch: number;
}

interface PlacementArbiterView {
	readonly outcome: ArbiterTransitionResult["_tag"];
	readonly code: string | null;
	readonly state: "settled" | "migrating" | "stored" | null;
	readonly hostId: string | null;
	readonly epoch: number;
	readonly holds: boolean;
	readonly activationPending: boolean;
	readonly cancelled: boolean;
}

const decodeState = Schema.decodeUnknownSync(ArbiterStateSchema);

export const placementArbiterKey = (scope: string, threadId: string): string =>
	`placement_arbiter:${scope}:${threadId}`;

interface PlacementArbiterDeadline {
	readonly migId: string;
	readonly expectedEpoch: number;
	readonly stage: "first" | "second";
	readonly dueAtMs: number;
}

const decodeRow = (row: { readonly key: string; readonly value_json: string }) => ({
	key: row.key,
	state: decodeState(JSON.parse(row.value_json)),
});

export function listPlacementArbitersTx(
	tx: SqliteReadSyncTx,
	scope?: string,
): readonly { readonly key: string; readonly state: ArbiterState }[] {
	const [from, to] = kvPrefixBounds(
		scope === undefined ? "placement_arbiter:" : `placement_arbiter:${scope}:`,
	);
	return tx
		.all<{ readonly key: string; readonly value_json: string }>(
			"SELECT key, value_json FROM kv WHERE key >= ? AND key < ? ORDER BY key",
			from,
			to,
		)
		.map(decodeRow);
}

export function pendingPlacementArbiterDeadline(
	state: ArbiterState,
): PlacementArbiterDeadline | undefined {
	const row = state.row;
	if (row?.state === "settled") {
		const reserved = row.preflight;
		return reserved === undefined || reserved.beginSent
			? undefined
			: {
					migId: reserved.migId,
					expectedEpoch: row.epoch,
					stage: "first",
					dueAtMs: reserved.deadlineMs,
				};
	}
	if (row?.state !== "migrating" || row.migration.phase === "releasing") return undefined;
	const migration = row.migration;
	if (migration.phase === "verified" && migration.secondDeadlineMs !== undefined)
		return migration.overdue
			? undefined
			: {
					migId: migration.migId,
					expectedEpoch: row.epoch,
					stage: "second",
					dueAtMs: migration.secondDeadlineMs,
				};
	return {
		migId: migration.migId,
		expectedEpoch: row.epoch,
		stage: "first",
		dueAtMs: migration.deadlineMs,
	};
}

export const homeMoveMarkerKey = (scope: string, homeEpoch: number): string =>
	`home_move:${scope}:${homeEpoch}`;

export function homeMovePendingTx(tx: SqliteReadSyncTx, scope: string): boolean {
	const [from, to] = kvPrefixBounds(`home_move:${scope}:`);
	return (
		tx.get(
			"SELECT 1 FROM kv WHERE key >= ? AND key < ? AND coalesce(json_extract(value_json, '$.done'), 0) = 0 LIMIT 1",
			from,
			to,
		) !== undefined
	);
}

export function pendingHomeMovesTx(
	tx: SqliteReadSyncTx,
): { readonly scope: string; readonly epoch: number; readonly updatedMs: number }[] {
	const [from, to] = kvPrefixBounds("home_move:");
	return tx
		.all<{ key: string; updated_ms: number }>(
			"SELECT key, updated_ms FROM kv WHERE key >= ? AND key < ? AND coalesce(json_extract(value_json, '$.done'), 0) = 0",
			from,
			to,
		)
		.flatMap(({ key, updated_ms }) => {
			const rest = key.slice("home_move:".length);
			const cut = rest.lastIndexOf(":");
			const epoch = Number(rest.slice(cut + 1));
			return cut > 0 && Number.isInteger(epoch)
				? [{ scope: rest.slice(0, cut), epoch, updatedMs: updated_ms }]
				: [];
		});
}

export function placementsSettledTx(
	tx: SqliteReadSyncTx,
	scope: string,
	placed: ReadonlyMap<string, { readonly hostId: string; readonly epoch: number }>,
): boolean {
	return listPlacementArbitersTx(tx, scope).every(({ state }) => {
		const row = state.row;
		if (row === null) return true;
		if (row.state !== "settled" || row.preflight !== undefined || row.activation !== undefined)
			return false;
		const routed = placed.get(state.threadId);
		return (
			routed === undefined ||
			routed.epoch > row.epoch ||
			(routed.epoch === row.epoch && routed.hostId === row.hostId)
		);
	});
}

export function readPlacementArbiterTx(
	tx: SqliteReadSyncTx,
	key: string,
): ArbiterState | undefined {
	const row = tx.get<{ readonly value_json: string }>(
		"SELECT value_json FROM kv WHERE key = ?",
		key,
	);
	return row === undefined ? undefined : decodeState(JSON.parse(row.value_json));
}

function seededRow(seed: PlacementArbiterSeed): PlacementRow {
	return {
		state: "settled",
		accountId: seed.accountId,
		threadId: seed.threadId,
		hostId: seed.hostId,
		epoch: seed.epoch,
		teleportPhase: "M0_Preflight",
	};
}

function seededState(prior: ArbiterState | undefined, seed: PlacementArbiterSeed): ArbiterState {
	return {
		...(prior ?? { receipts: {} }),
		accountId: seed.accountId,
		threadId: seed.threadId,
		row: seededRow(seed),
	};
}

function idleBehind(prior: ArbiterState, seed: PlacementArbiterSeed): boolean {
	const row = prior.row;
	return (
		row?.state === "settled" &&
		row.preflight === undefined &&
		row.activation === undefined &&
		row.epoch < seed.epoch
	);
}

function heldDeadline(state: ArbiterState, migId: string): number | undefined {
	const row = state.row;
	if (row?.state === "settled" && row.preflight?.migId === migId) return row.preflight.deadlineMs;
	if (row?.state === "migrating" && row.migration.migId === migId) return row.migration.deadlineMs;
	return undefined;
}

function withHeldDeadline(state: ArbiterState, op: ArbiterOp): ArbiterOp {
	if (op._tag !== "Preflight" && op._tag !== "Begin") return op;
	const held = heldDeadline(state, op.migId);
	return held === undefined ? op : { ...op, deadlineMs: held };
}

export function applyPlacementArbiterOpTx(
	tx: SqliteSyncTx,
	key: string,
	seed: PlacementArbiterSeed | undefined,
	op: ArbiterOp,
	nowMs: number,
): ArbiterTransitionResult | undefined {
	const stored = readPlacementArbiterTx(tx, key);
	const prior =
		seed !== undefined && (stored === undefined || idleBehind(stored, seed))
			? seededState(stored, seed)
			: stored;
	if (prior === undefined) return undefined;
	// invariant(specs/tla/teleport MissionMove.tla): a reservation or intent retried after reply loss reuses the deadline the arbiter already holds, so its receipt replays instead of conflicting, and every move expires at one deadline fixed when it was first reserved.
	const res = applyArbiterOp(prior, withHeldDeadline(prior, op));
	// invariant(specs/tla/teleport MissionMove.tla): the arbiter decision and its receipt commit in the same transaction that read the prior state, so two hosts racing for one placement serialise on this row.
	if (res._tag === "Applied") {
		tx.run(
			`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
			 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
			key,
			canonicalJson(res.state),
			nowMs,
		);
	}
	return res;
}

export function viewPlacementArbiter(
	res: ArbiterTransitionResult,
	migId: string,
): PlacementArbiterView {
	const row = res.state.row;
	return {
		outcome: res._tag,
		code: res._tag === "Rejected" ? res.code : null,
		state: row?.state ?? null,
		hostId: row === null || row.state === "stored" ? null : row.hostId,
		epoch: row?.epoch ?? 0,
		holds:
			(row?.state === "settled" && row.preflight?.migId === migId) ||
			(row?.state === "migrating" && row.migration.migId === migId),
		activationPending: row?.state === "settled" && row.activation !== undefined,
		cancelled: res.state.cancelledMigIds?.[migId] !== undefined,
	};
}

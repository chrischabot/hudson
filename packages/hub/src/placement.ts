import {
	type ArbiterOp,
	type ArbiterState,
	type ArbiterTransitionResult,
	applyArbiterOp,
} from "@hudson/protocol/arbiter";
import { canonicalBytes } from "@hudson/protocol/canonical";
import { base64UrlDecode, type P256PublicJwk, p256Verify } from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type HubError, hubError } from "./errors.ts";
import { type DurableStoragePort, execRun, queryAll, queryOne, runTx } from "./storage.ts";

type PlacementLifecycleState =
	| "settled"
	| "activating"
	| "retargeting"
	| "releasing"
	| "moved"
	| "timeout"
	| "attention";

interface PlacementRecord {
	readonly threadId: string;
	readonly hostId: string;
	readonly epoch: number;
	readonly state: PlacementLifecycleState;
	readonly targetKey?: string;
	readonly previousHostId?: string;
	readonly migrationId?: string;
	readonly reason?: string;
	readonly updatedAt: number;
}

interface SignedPlacementClaim {
	readonly threadId: string;
	readonly hostId: string;
	readonly epoch: number;
	readonly action: "activate" | "retarget" | "release" | "moved" | "timeout" | "attention";
	readonly signerJwk: P256PublicJwk;
	readonly signature: string;
}

interface PlacementRepointReport {
	readonly placement: PlacementRecord;
	readonly repointedMail: number;
	readonly repointedEvents: number;
}

export interface PlacementServiceApi {
	readonly seedPlacement: (params: {
		readonly threadId: string;
		readonly hostId: string;
		readonly epoch?: number;
		readonly targetKey?: string;
	}) => Effect.Effect<PlacementRecord, HubError>;
	readonly getPlacement: (threadId: string) => Effect.Effect<PlacementRecord | undefined, HubError>;
	readonly listPlacementsForHost: (
		hostId: string,
	) => Effect.Effect<readonly PlacementRecord[], HubError>;
	readonly verifyClaim: (claim: SignedPlacementClaim) => boolean;
	readonly transitionPlacement: (params: {
		readonly threadId: string;
		readonly expectedEpoch: number;
		readonly action: "activate" | "retarget" | "release" | "moved" | "timeout" | "attention";
		readonly targetHostId?: string;
		readonly migrationId?: string;
		readonly reason?: string;
		readonly claim?: SignedPlacementClaim;
	}) => Effect.Effect<PlacementRepointReport, HubError>;
	readonly applyArbiter: (
		state: ArbiterState,
		op: ArbiterOp,
	) => Effect.Effect<ArbiterTransitionResult, HubError>;
	readonly isEpochCurrent: (threadId: string, hostId: string, epoch: number) => boolean;
}

interface PlacementSqlRow extends Record<string, unknown> {
	readonly thread_id: string;
	readonly host_id: string;
	readonly epoch: number;
	readonly state: string;
	readonly row_json: string;
	readonly updated_at: number;
}

function verifySignedPlacementClaim(claim: SignedPlacementClaim): boolean {
	const bytes = canonicalBytes({
		domain: "hudson/placement-claim/v1",
		threadId: claim.threadId,
		hostId: claim.hostId,
		epoch: claim.epoch,
		action: claim.action,
	});
	return p256Verify(claim.signerJwk, bytes, base64UrlDecode(claim.signature));
}

export function makePlacementService(storage: DurableStoragePort): PlacementServiceApi {
	return {
		seedPlacement(params) {
			return Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const epoch = params.epoch ?? 1;
				if (!Number.isSafeInteger(epoch) || epoch < 1) {
					return yield* Effect.fail(
						hubError("invalid_request", 400, "Placement epoch must be >= 1"),
					);
				}
				return yield* runTx(storage, () => {
					const existing = queryOne<PlacementSqlRow>(
						storage.sql,
						`SELECT * FROM placements WHERE thread_id = ?`,
						params.threadId,
					);
					if (existing) {
						const parsed = JSON.parse(existing.row_json) as PlacementRecord;
						if (parsed.hostId === params.hostId && parsed.epoch === epoch) {
							return parsed;
						}
						throw hubError("conflict", 409, "Placement already seeded for thread");
					}
					const record: PlacementRecord = {
						threadId: params.threadId,
						hostId: params.hostId,
						epoch,
						state: "settled",
						...(params.targetKey !== undefined ? { targetKey: params.targetKey } : {}),
						updatedAt: nowMs,
					};
					execRun(
						storage.sql,
						`INSERT INTO placements (thread_id, host_id, epoch, state, row_json, updated_at)
						 VALUES (?, ?, ?, ?, ?, ?)`,
						record.threadId,
						record.hostId,
						record.epoch,
						record.state,
						JSON.stringify(record),
						nowMs,
					);
					return record;
				});
			});
		},

		getPlacement(threadId) {
			return runTx(storage, () => {
				const row = queryOne<PlacementSqlRow>(
					storage.sql,
					`SELECT * FROM placements WHERE thread_id = ?`,
					threadId,
				);
				return row ? (JSON.parse(row.row_json) as PlacementRecord) : undefined;
			});
		},

		listPlacementsForHost(hostId) {
			return runTx(storage, () => {
				const rows = queryAll<PlacementSqlRow>(
					storage.sql,
					`SELECT * FROM placements WHERE host_id = ? ORDER BY updated_at DESC`,
					hostId,
				);
				return rows.map((row) => JSON.parse(row.row_json) as PlacementRecord);
			});
		},

		verifyClaim: verifySignedPlacementClaim,

		transitionPlacement(params) {
			return Effect.gen(function* () {
				if (params.claim && !verifySignedPlacementClaim(params.claim)) {
					return yield* Effect.fail(
						hubError("invalid_signature", 403, "Invalid signed placement claim"),
					);
				}
				const nowMs = yield* Clock.currentTimeMillis;
				return yield* runTx(storage, () => {
					// invariant(AD-21): placement fence, epoch advance, and held mail/event repoint commit atomically
					const row = queryOne<PlacementSqlRow>(
						storage.sql,
						`SELECT * FROM placements WHERE thread_id = ?`,
						params.threadId,
					);
					if (!row) {
						throw hubError("not_found", 404, "Thread placement not found");
					}
					const current = JSON.parse(row.row_json) as PlacementRecord;
					if (current.epoch !== params.expectedEpoch) {
						throw hubError("fenced", 409, "Placement epoch fenced", {
							currentEpoch: current.epoch,
							currentHostId: current.hostId,
						});
					}
					if (params.claim) {
						if (
							params.claim.threadId !== params.threadId ||
							params.claim.action !== params.action ||
							params.claim.epoch < current.epoch
						) {
							throw hubError("fenced", 409, "Signed placement claim does not match transition");
						}
					}

					const previousHostId = current.hostId;
					let nextHostId = current.hostId;
					let nextEpoch = current.epoch;
					let nextState: PlacementLifecycleState = current.state;
					let repointedMail = 0;
					let repointedEvents = 0;

					switch (params.action) {
						case "activate": {
							nextHostId = params.targetHostId ?? current.hostId;
							nextEpoch = current.epoch + 1;
							nextState = "settled";
							break;
						}
						case "retarget": {
							if (!params.targetHostId) {
								throw hubError("invalid_request", 400, "retarget requires targetHostId");
							}
							nextHostId = params.targetHostId;
							nextEpoch = current.epoch + 1;
							nextState = "settled";
							break;
						}
						case "release": {
							nextState = "releasing";
							break;
						}
						case "moved": {
							if (!params.targetHostId) {
								throw hubError("invalid_request", 400, "moved requires targetHostId");
							}
							nextHostId = params.targetHostId;
							nextEpoch = current.epoch + 1;
							nextState = "moved";
							break;
						}
						case "timeout": {
							nextEpoch = current.epoch + 1;
							nextState = "timeout";
							break;
						}
						case "attention": {
							nextState = "attention";
							break;
						}
					}

					const nextRecord: PlacementRecord = {
						threadId: params.threadId,
						hostId: nextHostId,
						epoch: nextEpoch,
						state: nextState,
						...(current.targetKey !== undefined ? { targetKey: current.targetKey } : {}),
						...(previousHostId !== nextHostId ? { previousHostId } : {}),
						...(params.migrationId !== undefined ? { migrationId: params.migrationId } : {}),
						...(params.reason !== undefined ? { reason: params.reason } : {}),
						updatedAt: nowMs,
					};

					execRun(
						storage.sql,
						`UPDATE placements
						 SET host_id = ?, epoch = ?, state = ?, row_json = ?, updated_at = ?
						 WHERE thread_id = ?`,
						nextRecord.hostId,
						nextRecord.epoch,
						nextRecord.state,
						JSON.stringify(nextRecord),
						nowMs,
						nextRecord.threadId,
					);

					if (nextHostId !== previousHostId || nextEpoch > current.epoch) {
						repointedMail = execRun(
							storage.sql,
							`UPDATE mail_items
							 SET host_id = ?, placement_epoch = ?, state = 'pending', offered_conn = NULL, updated_at = ?
							 WHERE thread_id = ? AND (placement_epoch IS NULL OR placement_epoch < ?)`,
							nextHostId,
							nextEpoch,
							nowMs,
							params.threadId,
							nextEpoch,
						);
						repointedEvents = execRun(
							storage.sql,
							`UPDATE event_queue
							 SET host_id = ?, placement_epoch = ?, state = 'queued', offered_conn = NULL
							 WHERE thread_id = ? AND state IN ('queued', 'offered', 'held')
							   AND (placement_epoch IS NULL OR placement_epoch < ?)`,
							nextHostId,
							nextEpoch,
							params.threadId,
							nextEpoch,
						);
					}

					return {
						placement: nextRecord,
						repointedMail,
						repointedEvents,
					};
				});
			});
		},

		applyArbiter(state, op) {
			return Effect.sync(() => applyArbiterOp(state, op));
		},

		isEpochCurrent(threadId, hostId, epoch) {
			const row = queryOne<{ host_id: string; epoch: number }>(
				storage.sql,
				`SELECT host_id, epoch FROM placements WHERE thread_id = ?`,
				threadId,
			);
			if (!row) return true;
			return row.host_id === hostId && epoch >= row.epoch;
		},
	};
}

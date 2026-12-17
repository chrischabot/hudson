import { stat } from "node:fs/promises";
import { join } from "node:path";
import { bpVersion, rpVersion, sspMajor, sspMinMinor, sspMinor } from "@hudson/protocol/version";
import { type JournalOp, openThreadJournal } from "@hudson/store/journal";
import { acquireThreadLock } from "@hudson/store/lock";
import { makeRecoveryService } from "@hudson/store/recovery";
import { SUPPORTED_THREAD_SCHEMA_VERSION } from "@hudson/store/schema-v1";
import { openSqliteDatabase } from "@hudson/store/sqlite";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { RUNNER_MAINT_OPERATIONS } from "../arguments.ts";
import {
	buildRunnerIdentity,
	makeTaggedMaintError,
	normalizeLifecycle,
	normalizePlacementState,
	normalizeTitleSource,
} from "./helpers.ts";
import { type MaintSpawnRecord, SHA256_HEX_RE } from "./types.ts";

function runnerCapabilitiesPayload(version: string): Readonly<Record<string, unknown>> {
	return {
		version,
		rpVersion,
		bpVersion,
		ssp: { major: sspMajor, minor: sspMinor, minMinor: sspMinMinor },
		schemaVersion: SUPPORTED_THREAD_SCHEMA_VERSION,
		maintenanceOperations: [...RUNNER_MAINT_OPERATIONS],
		capabilities: {
			"hudson.core": 1,
			"hudson.turn": 1,
			"hudson.snapshot-container": 1,
			"hudson.thread-archive": 1,
		},
	};
}

export function executeCapabilitiesOp(
	version: string,
): Effect.Effect<Readonly<Record<string, unknown>>> {
	return Effect.succeed(runnerCapabilitiesPayload(version));
}

export function executePatchOp(
	threadId: string,
	record: MaintSpawnRecord,
	version: string,
): Effect.Effect<Readonly<Record<string, unknown>>, unknown> {
	return Effect.scoped(
		Effect.gen(function* () {
			if (record.patch === undefined) {
				return yield* Effect.fail(
					makeTaggedMaintError("usage", "Patch operation requires patch payload."),
				);
			}
			const now = yield* Clock.currentTimeMillis;
			const journal = yield* openThreadJournal({
				directory: record.threadDir,
				runner: buildRunnerIdentity(record, version),
				expectedPlacementEpoch: record.placementEpoch,
				allowedPlacementStates: ["active", "quiescing", "migrating"],
				skipDirtyPreflight: true,
			});

			const patch = record.patch;
			const normalizedLifecycle =
				patch.lifecycle !== undefined ? normalizeLifecycle(patch.lifecycle) : undefined;
			const updateOp: Extract<JournalOp, { readonly _tag: "UpdateMeta" }> = {
				_tag: "UpdateMeta",
				...(patch.title !== undefined ? { title: patch.title } : {}),
				...(patch.titleSource !== undefined
					? { titleSource: normalizeTitleSource(patch.titleSource) }
					: {}),
				...(patch.pinned !== undefined ? { pinned: patch.pinned } : {}),
				...(patch.pinOrderKey !== undefined ? { pinOrderKey: patch.pinOrderKey } : {}),
				...(patch.lastVisitedMs !== undefined ? { lastVisitedMs: patch.lastVisitedMs } : {}),
				...(normalizedLifecycle !== undefined
					? {
							lifecycle: normalizedLifecycle,
							...(normalizedLifecycle === "archived" ? { archivedMs: now } : {}),
						}
					: {}),
				...(patch.accessJson !== undefined ? { accessJson: patch.accessJson } : {}),
				...(patch.placement !== undefined
					? {
							placementState: normalizePlacementState(patch.placement.to),
							...(patch.placement.migrationId !== undefined
								? { migrationId: patch.placement.migrationId }
								: {}),
							...(patch.placement.peerHostId !== undefined
								? { peerHostId: patch.placement.peerHostId }
								: {}),
						}
					: {}),
				updatedMs: now,
			};

			const committed = yield* journal.commitBatch([updateOp], () => ({ patched: true }));
			if (committed._tag === "PartialPrefix") {
				return yield* Effect.fail(
					makeTaggedMaintError(
						committed.reason.code === "invalid_op" ? "incompatible" : "storage",
						committed.reason.message,
					),
				);
			}
			const meta = yield* journal.read((tx) => tx.getMeta());
			yield* journal.finish;

			return {
				operation: "patch",
				threadId,
				batchSeq: committed.batchSeq,
				placementEpoch: meta.placement_epoch,
				placementState: meta.placement_state,
				writerEpoch: journal.writerEpoch,
				title: meta.title,
				pinned: meta.pinned === 1,
				lifecycle: meta.lifecycle,
			};
		}),
	);
}

export function executeReleaseOp(
	threadId: string,
	record: MaintSpawnRecord,
	version: string,
): Effect.Effect<Readonly<Record<string, unknown>>, unknown> {
	return Effect.scoped(
		Effect.gen(function* () {
			const placement = record.patch?.placement;
			if (
				placement === undefined ||
				placement.to !== "released" ||
				placement.migrationId === undefined ||
				placement.sha256 === undefined ||
				!SHA256_HEX_RE.test(placement.sha256)
			) {
				return yield* Effect.fail(
					makeTaggedMaintError(
						"usage",
						"Release operation requires patch.placement with to='released', migrationId, and 64-hex sha256.",
					),
				);
			}

			const recovery = makeRecoveryService();
			const journal = yield* openThreadJournal({
				directory: record.threadDir,
				runner: buildRunnerIdentity(record, version),
				expectedPlacementEpoch: record.placementEpoch,
				allowedPlacementStates: ["active", "quiescing", "migrating", "released"],
				skipDirtyPreflight: true,
			});

			const currentState = journal.placementState();
			if (currentState === "active") {
				yield* recovery.persistSourceReservation({
					connection: journal.connection,
					journal,
					hostId: record.hostId,
					placementEpoch: record.placementEpoch,
					migrationId: placement.migrationId,
					peerHostId: placement.peerHostId ?? record.hostId,
					expectedSnapshotDigest: placement.sha256,
				});
			}

			const released = yield* recovery.releaseOwnedPlacement({
				connection: journal.connection,
				journal,
				hostId: record.hostId,
				placementEpoch: record.placementEpoch,
				migrationId: placement.migrationId,
				expectedSnapshotDigest: placement.sha256,
				...(placement.peerHostId !== undefined ? { peerHostId: placement.peerHostId } : {}),
			});
			yield* journal.finish;

			return {
				operation: "release",
				threadId,
				released: released.released,
				duplicate: released.duplicate,
				placementEpoch: released.placementEpoch,
				placementState: "released",
				migrationId: released.migrationId,
				expectedSnapshotDigest: released.expectedSnapshotDigest,
			};
		}),
	);
}

export function executeTombstoneOp(
	threadId: string,
	record: MaintSpawnRecord,
	version: string,
): Effect.Effect<Readonly<Record<string, unknown>>, unknown> {
	return Effect.scoped(
		Effect.gen(function* () {
			const placement = record.patch?.placement;
			if (placement === undefined || (placement.to !== "moved" && placement.to !== "released")) {
				return yield* Effect.fail(
					makeTaggedMaintError(
						"usage",
						"Tombstone operation requires patch.placement.to='moved' or 'released'.",
					),
				);
			}
			const now = yield* Clock.currentTimeMillis;
			yield* acquireThreadLock(record.threadDir, buildRunnerIdentity(record, version));
			const dbPath = join(record.threadDir, "thread.sqlite");
			const conn = yield* openSqliteDatabase(dbPath, "safe", { create: false });

			const result = yield* conn.writeImmediate((tx) => {
				const meta = tx.get<{
					readonly thread_id: string;
					readonly host_id: string;
					readonly placement_epoch: number;
					readonly writer_epoch: number;
					readonly next_commit_seq: number;
					readonly placement_state: string;
					readonly migration_id: string | null;
					readonly peer_host_id: string | null;
				}>(
					"SELECT thread_id, host_id, placement_epoch, writer_epoch, next_commit_seq, placement_state, migration_id, peer_host_id FROM thread_meta WHERE singleton = 1",
				);
				if (meta === undefined) {
					return {
						ok: false as const,
						error: makeTaggedMaintError("storage", "Missing thread_meta row during tombstone."),
					};
				}
				if (
					meta.thread_id !== threadId ||
					meta.host_id !== record.hostId ||
					meta.placement_epoch !== record.placementEpoch
				) {
					return {
						ok: false as const,
						error: makeTaggedMaintError(
							"incompatible",
							`Tombstone fence mismatch for ${threadId} at epoch ${record.placementEpoch}.`,
						),
					};
				}
				if (meta.placement_state !== "released" && meta.placement_state !== "migrating") {
					return {
						ok: false as const,
						error: makeTaggedMaintError(
							"incompatible",
							`Cannot tombstone thread in placement_state '${meta.placement_state}'; release it first.`,
						),
					};
				}
				const nextMigrationId = placement.migrationId ?? meta.migration_id;
				const nextPeerHostId = placement.peerHostId ?? meta.peer_host_id;
				const nextWriterEpoch = meta.writer_epoch + 1;
				const commitSeq = meta.next_commit_seq;
				tx.run(
					"UPDATE thread_meta SET placement_state = 'released', lifecycle = 'archived', archived_ms = ?, migration_id = ?, peer_host_id = ?, writer_epoch = ?, next_commit_seq = ?, updated_ms = ? WHERE singleton = 1",
					now,
					nextMigrationId,
					nextPeerHostId,
					nextWriterEpoch,
					commitSeq + 1,
					now,
				);
				tx.run(
					"INSERT INTO thread_events (at_ms, kind, host_id, placement_epoch, writer_epoch, commit_seq, detail_json) VALUES (?, 'released', ?, ?, ?, ?, ?)",
					now,
					record.hostId,
					meta.placement_epoch,
					nextWriterEpoch,
					commitSeq,
					JSON.stringify({
						tombstoned: true,
						migrationId: nextMigrationId,
						peerHostId: nextPeerHostId,
						sha256: placement.sha256 ?? null,
					}),
				);
				return {
					ok: true as const,
					placementEpoch: meta.placement_epoch,
					migrationId: nextMigrationId,
				};
			});
			yield* conn.close;
			if (!result.ok) {
				return yield* Effect.fail(result.error);
			}

			return {
				operation: "tombstone",
				threadId,
				tombstoned: true,
				placementState: "moved",
				persistedPlacementState: "released",
				placementEpoch: result.placementEpoch,
				migrationId: result.migrationId,
			};
		}),
	);
}

export function executeCheckOp(
	threadId: string,
	record: MaintSpawnRecord,
	version: string,
): Effect.Effect<Readonly<Record<string, unknown>>, unknown> {
	return Effect.scoped(
		Effect.gen(function* () {
			const dbPath = join(record.threadDir, "thread.sqlite");
			const journal = yield* openThreadJournal({
				directory: record.threadDir,
				runner: buildRunnerIdentity(record, version),
				expectedPlacementEpoch: record.placementEpoch,
				allowedPlacementStates: ["active", "quiescing", "migrating", "released", "forked"],
				skipDirtyPreflight: true,
			});

			const summary = yield* journal.connection.readQueryOnly((tx) => {
				const quick = tx.all<{ readonly quick_check: string }>("PRAGMA quick_check");
				const integrity = tx.all<{ readonly integrity_check: string }>("PRAGMA integrity_check");
				return {
					quickCheckOk: quick.length === 1 && quick[0]?.quick_check === "ok",
					integrityCheckOk: integrity.length === 1 && integrity[0]?.integrity_check === "ok",
				};
			});
			const threadData = yield* journal.read((tx) => ({
				meta: tx.getMeta(),
				entriesCount: tx.listEntries(1).length,
			}));

			yield* journal.finish;

			const walStat = yield* Effect.tryPromise({
				try: async () => {
					try {
						const info = await stat(`${dbPath}-wal`);
						return info.size;
					} catch {
						return 0;
					}
				},
				catch: () => 0,
			});

			if (!summary.quickCheckOk || !summary.integrityCheckOk) {
				return yield* Effect.fail(
					makeTaggedMaintError("storage", "SQLite integrity check failed for thread."),
				);
			}
			if (threadData.meta.thread_id !== threadId) {
				return yield* Effect.fail(
					makeTaggedMaintError(
						"incompatible",
						`Thread metadata id ${threadData.meta.thread_id} does not match ${threadId}.`,
					),
				);
			}

			return {
				operation: "check",
				verified: true,
				threadId,
				schemaVersion: SUPPORTED_THREAD_SCHEMA_VERSION,
				quickCheck: "ok",
				integrityCheck: "ok",
				placementEpoch: threadData.meta.placement_epoch,
				placementState: threadData.meta.placement_state,
				writerEpoch: journal.writerEpoch,
				entriesCount: threadData.entriesCount,
				walBytes: walStat,
			};
		}),
	);
}

export function executeSetEpochOp(
	threadId: string,
	record: MaintSpawnRecord,
	version: string,
	restoredCheckpointMs: number | undefined,
): Effect.Effect<Readonly<Record<string, unknown>>, unknown> {
	return Effect.scoped(
		Effect.gen(function* () {
			const targetEpoch = record.setEpoch?.targetEpoch ?? record.placementEpoch;
			if (!Number.isSafeInteger(targetEpoch) || targetEpoch < 1) {
				return yield* Effect.fail(
					makeTaggedMaintError("usage", "set-epoch requires a positive integer epoch."),
				);
			}
			const now = yield* Clock.currentTimeMillis;
			const dbPath = join(record.threadDir, "thread.sqlite");
			const current = yield* Effect.scoped(
				Effect.gen(function* () {
					yield* acquireThreadLock(record.threadDir, buildRunnerIdentity(record, version));
					const conn = yield* openSqliteDatabase(dbPath, "safe", { create: false });
					const row = yield* conn.readQueryOnly((tx) =>
						tx.get<{
							readonly thread_id: string;
							readonly host_id: string;
							readonly placement_epoch: number;
							readonly placement_state: string;
							readonly writer_epoch: number;
						}>(
							"SELECT thread_id, host_id, placement_epoch, placement_state, writer_epoch FROM thread_meta WHERE singleton = 1",
						),
					);
					yield* conn.close;
					return row;
				}),
			);

			if (current === undefined) {
				return yield* Effect.fail(
					makeTaggedMaintError("storage", "Thread metadata row missing during set-epoch."),
				);
			}
			if (current.thread_id !== threadId || current.host_id !== record.hostId) {
				return yield* Effect.fail(
					makeTaggedMaintError(
						"incompatible",
						"Thread identity or host does not match thread_meta.",
					),
				);
			}
			if (targetEpoch < current.placement_epoch) {
				return yield* Effect.fail(
					makeTaggedMaintError(
						"epoch_regression",
						`Refusing placement epoch regression from ${current.placement_epoch} to ${targetEpoch}.`,
					),
				);
			}

			const journal = yield* openThreadJournal({
				directory: record.threadDir,
				runner: buildRunnerIdentity(record, version),
				expectedPlacementEpoch: current.placement_epoch,
				allowedPlacementStates: ["active", "quiescing", "migrating"],
				skipDirtyPreflight: true,
			});

			const recovery = makeRecoveryService();
			const committed = yield* journal.commitBatch(
				[
					{
						_tag: "UpdateMeta",
						placementEpoch: targetEpoch,
						updatedMs: now,
					},
				],
				() => ({ epochUpdated: true }),
			);
			if (committed._tag === "PartialPrefix") {
				return yield* Effect.fail(
					makeTaggedMaintError(
						committed.reason.code === "invalid_op" ? "incompatible" : "storage",
						committed.reason.message,
					),
				);
			}
			const event = yield* recovery.recordRecoveryEvent(
				journal.connection,
				"restore",
				{
					previousEpoch: current.placement_epoch,
					targetEpoch,
					reason: record.setEpoch?.reason ?? "maint:set-epoch",
					...(restoredCheckpointMs !== undefined ? { restoredCheckpointMs } : {}),
				},
				{ journal },
			);
			yield* journal.finish;

			return {
				operation: "set-epoch",
				threadId,
				previousEpoch: current.placement_epoch,
				placementEpoch: targetEpoch,
				batchSeq: committed.batchSeq,
				eventId: event.eventId,
				...(restoredCheckpointMs !== undefined ? { restoredCheckpointMs } : {}),
			};
		}),
	);
}

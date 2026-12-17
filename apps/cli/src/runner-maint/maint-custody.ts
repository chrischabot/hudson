import { constants as fsConstants } from "node:fs";
import { mkdir, open, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import { makeMoveExportService } from "@hudson/store/export";
import { ensurePrivateDirectorySync } from "@hudson/store/fs";
import { type JournalOp, openThreadJournal, type ThreadEntryRow } from "@hudson/store/journal";
import { makeRecoveryService } from "@hudson/store/recovery";
import type { SchemaCapabilityRow, SchemaComponentRow, ThreadKind } from "@hudson/store/schema-v1";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { buildRunnerIdentity, makeTaggedMaintError, resolveMaintStreamKey } from "./helpers.ts";
import { isHostId, isMigrationId, isThreadId, type MaintSpawnRecord } from "./types.ts";

export function executeExportOp(
	threadId: string,
	record: MaintSpawnRecord,
	version: string,
): Effect.Effect<Readonly<Record<string, unknown>>, unknown> {
	return Effect.scoped(
		Effect.gen(function* () {
			if (record.export === undefined) {
				return yield* Effect.fail(
					makeTaggedMaintError("usage", "Export operation requires export payload."),
				);
			}
			const now = yield* Clock.currentTimeMillis;
			const moveExport = makeMoveExportService();
			const dbPath = join(record.threadDir, "thread.sqlite");
			const outputPath =
				record.export.outputPath ??
				(record.export.spoolDir !== undefined
					? join(record.export.spoolDir, `${threadId}.snapshot`)
					: undefined);
			if (outputPath === undefined || !isAbsolute(outputPath)) {
				return yield* Effect.fail(
					makeTaggedMaintError("usage", "Export requires absolute outputPath or spoolDir."),
				);
			}

			const stageDir =
				record.export.spoolDir !== undefined
					? record.export.spoolDir
					: join(resolve(outputPath, ".."), `.stage-${threadId}-${now}`);
			yield* Effect.tryPromise({
				try: () => mkdir(stageDir, { recursive: true, mode: 0o700 }),
				catch: (cause) => makeTaggedMaintError("storage", String(cause)),
			});

			const journal = yield* openThreadJournal({
				directory: record.threadDir,
				runner: buildRunnerIdentity(record, version),
				expectedPlacementEpoch: record.placementEpoch,
				allowedPlacementStates: ["active", "quiescing", "migrating"],
				skipDirtyPreflight: true,
			});
			if (
				record.export.migrationId !== undefined &&
				record.export.peerHostId !== undefined &&
				journal.placementState() === "active"
			) {
				const recovery = makeRecoveryService();
				yield* recovery.persistSourceReservation({
					connection: journal.connection,
					journal,
					hostId: record.hostId,
					placementEpoch: record.placementEpoch,
					migrationId: record.export.migrationId,
					peerHostId: record.export.peerHostId,
				});
			}
			const meta = yield* journal.read((tx) => tx.getMeta());
			const writerEpoch = journal.writerEpoch;
			yield* journal.finish;

			const coldCopyPath = join(stageDir, "thread.sqlite");
			const copy = yield* moveExport.createColdCopy({
				databasePath: dbPath,
				outputPath: coldCopyPath,
			});

			const written = yield* moveExport.writeSnapshotContainerFile(
				outputPath,
				{
					format: "hudson.snapshot-container/1",
					threadId,
					placementEpoch: meta.placement_epoch,
					writerEpoch,
					createdMs: now,
					members: [
						{
							name: "thread.sqlite",
							bytes: copy.bytes,
							sha256: copy.sha256,
						},
					],
				},
				new Map([["thread.sqlite", coldCopyPath]]),
				{ streamKey: resolveMaintStreamKey(threadId, record.export.streamKeyHex) },
			);

			return {
				operation: "export",
				threadId,
				path: written.path,
				bytes: written.bytes,
				manifestSha256: written.manifestSha256,
				databaseSha256: copy.sha256,
				placementEpoch: meta.placement_epoch,
				writerEpoch,
			};
		}),
	);
}

export function executeInspectCustodyOp(
	threadId: string,
	record: MaintSpawnRecord,
): Effect.Effect<Readonly<Record<string, unknown>>, unknown> {
	return Effect.gen(function* () {
		const spec = record.inspectCustody;
		if (spec === undefined || !isAbsolute(spec.path)) {
			return yield* Effect.fail(
				makeTaggedMaintError("usage", "inspect-custody requires absolute inspectCustody.path."),
			);
		}
		const moveExport = makeMoveExportService();
		const bytes = yield* Effect.tryPromise({
			try: () => Bun.file(spec.path).bytes(),
			catch: (cause) => makeTaggedMaintError("storage", String(cause)),
		});
		const decoded = yield* moveExport.decodeSnapshotContainer(bytes, {
			streamKey: resolveMaintStreamKey(threadId, spec.streamKeyHex),
		});
		if (decoded.manifest.threadId !== threadId) {
			return yield* Effect.fail(
				makeTaggedMaintError(
					"incompatible",
					`Custody snapshot threadId ${decoded.manifest.threadId} does not match ${threadId}.`,
				),
			);
		}
		if (spec.sha256 !== undefined && decoded.manifestSha256 !== spec.sha256) {
			return yield* Effect.fail(
				makeTaggedMaintError(
					"incompatible",
					`Custody snapshot manifest digest mismatch: expected ${spec.sha256}, got ${decoded.manifestSha256}.`,
				),
			);
		}
		return {
			operation: "inspect-custody",
			valid: true,
			threadId: decoded.manifest.threadId,
			placementEpoch: decoded.manifest.placementEpoch,
			writerEpoch: decoded.manifest.writerEpoch,
			manifestSha256: decoded.manifestSha256,
			members: decoded.manifest.members.map((m) => ({
				name: m.name,
				bytes: m.bytes,
				sha256: m.sha256,
			})),
		};
	});
}

export function executeImportVerifyOp(
	threadId: string,
	record: MaintSpawnRecord,
): Effect.Effect<Readonly<Record<string, unknown>>, unknown> {
	return Effect.gen(function* () {
		const spec = record.importVerify;
		if (spec === undefined) {
			return yield* Effect.fail(
				makeTaggedMaintError("usage", "import-verify requires importVerify payload."),
			);
		}
		const moveExport = makeMoveExportService();
		const recovery = makeRecoveryService();
		let dbPath = spec.databasePath;
		let manifestSha256: string | undefined;

		if (spec.containerPath !== undefined) {
			if (!isAbsolute(spec.containerPath)) {
				return yield* Effect.fail(
					makeTaggedMaintError("usage", "importVerify.containerPath must be absolute."),
				);
			}
			const extractDir = record.threadDir;
			yield* Effect.try({
				try: () => ensurePrivateDirectorySync(extractDir, { recursive: true }),
				catch: (cause) => makeTaggedMaintError("storage", String(cause)),
			});
			const extracted = yield* moveExport.extractSnapshotContainerFile(
				spec.containerPath,
				extractDir,
				{ streamKey: resolveMaintStreamKey(threadId, spec.streamKeyHex) },
			);
			manifestSha256 = extracted.manifestSha256;
			dbPath = extracted.memberPaths.get("thread.sqlite") ?? join(extractDir, "thread.sqlite");
		}

		if (dbPath === undefined || !isAbsolute(dbPath)) {
			return yield* Effect.fail(
				makeTaggedMaintError("usage", "import-verify requires databasePath or containerPath."),
			);
		}

		const verified = yield* recovery.verifyStagedImport({
			databasePath: dbPath,
			expectedThreadId: threadId,
			...(spec.expectedSourceHostId !== undefined
				? { expectedSourceHostId: spec.expectedSourceHostId }
				: {}),
			...(spec.expectedSourcePlacementEpoch !== undefined
				? { expectedSourcePlacementEpoch: spec.expectedSourcePlacementEpoch }
				: {}),
			...(spec.expectedSnapshotDigest !== undefined
				? { expectedSnapshotDigest: spec.expectedSnapshotDigest }
				: {}),
		});

		return {
			operation: "import-verify",
			verified: true,
			threadId: verified.threadId,
			databasePath: verified.databasePath,
			sha256: verified.sha256,
			bytes: verified.bytes,
			placementEpoch: verified.placementEpoch,
			writerEpoch: verified.writerEpoch,
			placementState: verified.placementState,
			cleanClose: verified.cleanClose,
			...(manifestSha256 !== undefined ? { manifestSha256 } : {}),
		};
	});
}

export function executeActivateOp(
	threadId: string,
	record: MaintSpawnRecord,
	version: string,
): Effect.Effect<Readonly<Record<string, unknown>>, unknown> {
	return Effect.gen(function* () {
		const act = record.activation;
		if (act === undefined) {
			return yield* Effect.fail(
				makeTaggedMaintError("usage", "activate requires activation payload."),
			);
		}
		if (!isHostId(act.sourceHostId) || !isMigrationId(act.migrationId)) {
			return yield* Effect.fail(
				makeTaggedMaintError("usage", "activate requires valid sourceHostId and migrationId."),
			);
		}
		const recovery = makeRecoveryService();
		const activated = yield* recovery.activateImportedThread({
			directory: record.threadDir,
			runner: buildRunnerIdentity(record, version),
			expectedThreadId: threadId,
			sourceHostId: act.sourceHostId,
			targetPlacementEpoch: record.placementEpoch,
			migrationId: act.migrationId,
			activationIntent: act.activationIntent,
			expectedSnapshotDigest: act.expectedSnapshotDigest,
			...(act.restoredHeadEntryId !== undefined
				? { restoredHeadEntryId: act.restoredHeadEntryId }
				: {}),
		});

		return {
			operation: "activate",
			threadId: activated.threadId,
			activated: activated.activated,
			duplicate: activated.duplicate,
			placementEpoch: activated.placementEpoch,
			writerEpoch: activated.writerEpoch,
			placementState: activated.summary.placementState,
		};
	});
}

export function executeForkCopyOp(
	threadId: string,
	record: MaintSpawnRecord,
	version: string,
): Effect.Effect<Readonly<Record<string, unknown>>, unknown> {
	return Effect.scoped(
		Effect.gen(function* () {
			const spec = record.forkCopy;
			if (spec === undefined || !isAbsolute(spec.destDir) || !isThreadId(spec.targetThreadId)) {
				return yield* Effect.fail(
					makeTaggedMaintError(
						"usage",
						"fork-copy requires forkCopy.destDir (absolute) and valid forkCopy.targetThreadId.",
					),
				);
			}
			const now = yield* Clock.currentTimeMillis;

			const source = yield* openThreadJournal({
				directory: record.threadDir,
				runner: buildRunnerIdentity(record, version),
				expectedPlacementEpoch: record.placementEpoch,
				allowedPlacementStates: ["active", "quiescing", "migrating", "released"],
				skipDirtyPreflight: true,
			});
			const sourceData = yield* source.read((tx) => ({
				meta: tx.getMeta(),
				entries: tx.listEntries(1),
			}));
			yield* source.finish;

			yield* Effect.try({
				try: () => ensurePrivateDirectorySync(spec.destDir, { recursive: true }),
				catch: (cause) => makeTaggedMaintError("storage", String(cause)),
			});

			const forked = yield* openThreadJournal({
				directory: spec.destDir,
				runner: buildRunnerIdentity(record, version),
				create: true,
				init: {
					threadId: spec.targetThreadId,
					accountId: sourceData.meta.account_id,
					kind: (["direct", "project", "chief", "errand", "helper"].includes(sourceData.meta.kind)
						? sourceData.meta.kind
						: "direct") as ThreadKind,
					lifecycle: "active",
					title: spec.title ?? sourceData.meta.title ?? `Fork of ${threadId}`,
					titleSource: spec.title !== undefined ? "owner" : sourceData.meta.title_source,
					projectId: sourceData.meta.project_id,
					staffId: sourceData.meta.staff_id,
					role: sourceData.meta.role,
					inferenceProfileId: sourceData.meta.inference_profile_id,
					compactionProfile: sourceData.meta.compaction_profile,
					workKind: sourceData.meta.work_kind,
					accessJson: sourceData.meta.access_json,
					hostId: record.hostId,
					placementEpoch: 1,
					placementState: "active",
					createdMs: now,
					updatedMs: now,
					forkJson: JSON.stringify({
						sourceThreadId: threadId,
						sourcePlacementEpoch: sourceData.meta.placement_epoch,
						forkedAtMs: now,
					}),
				},
				skipDirtyPreflight: true,
			});

			const ops: JournalOp[] = sourceData.entries.map((entry: ThreadEntryRow) => ({
				_tag: "AppendEntry",
				conversationId: 1,
				kind: entry.kind,
				headEntryId: "self",
				createdMs: entry.created_ms,
				payloadJson: entry.payload_json,
			}));
			if (ops.length > 0) {
				yield* forked.commitBatch(ops, () => ({ copied: ops.length }));
			}
			yield* forked.finish;

			return {
				operation: "fork-copy",
				sourceThreadId: threadId,
				targetThreadId: spec.targetThreadId,
				destDir: spec.destDir,
				copiedEntries: ops.length,
				placementEpoch: 1,
			};
		}),
	);
}

export function executeOwnerExportOp(
	threadId: string,
	record: MaintSpawnRecord,
	version: string,
): Effect.Effect<Readonly<Record<string, unknown>>, unknown> {
	return Effect.scoped(
		Effect.gen(function* () {
			const spec = record.ownerExport;
			if (spec === undefined || !isAbsolute(spec.spoolParent) || !isMigrationId(spec.exportId)) {
				return yield* Effect.fail(
					makeTaggedMaintError(
						"usage",
						"owner-export requires absolute spoolParent, valid exportId, and format.",
					),
				);
			}
			const now = yield* Clock.currentTimeMillis;
			const moveExport = makeMoveExportService();
			const outDir = join(spec.spoolParent, `${threadId}-${spec.exportId}`);
			yield* Effect.tryPromise({
				try: () => mkdir(outDir, { recursive: true, mode: 0o700 }),
				catch: (cause) => makeTaggedMaintError("storage", String(cause)),
			});

			const journal = yield* openThreadJournal({
				directory: record.threadDir,
				runner: buildRunnerIdentity(record, version),
				expectedPlacementEpoch: record.placementEpoch,
				allowedPlacementStates: ["active", "quiescing", "migrating", "released"],
				skipDirtyPreflight: true,
			});

			const snapshotData = yield* journal.read((tx) => ({
				meta: tx.getMeta(),
				entries: tx.listEntries(1),
			}));
			const schemaInfo = yield* journal.connection.readQueryOnly((tx) => {
				const schemaFloors = tx.all<SchemaComponentRow>(
					"SELECT component, version, min_reader_version FROM hudson_schema ORDER BY component ASC",
				);
				const capabilities = tx.all<SchemaCapabilityRow>(
					"SELECT name, min_version FROM thread_capabilities ORDER BY name ASC",
				);
				return { schemaFloors, capabilities };
			});
			const writerEpoch = journal.writerEpoch;
			yield* journal.finish;

			const coldCopyPath = join(outDir, "thread.sqlite");
			const copy = yield* moveExport.createColdCopy({
				databasePath: join(record.threadDir, "thread.sqlite"),
				outputPath: coldCopyPath,
			});

			if (spec.format === "jsonl") {
				const transcriptPath = join(outDir, "transcript.jsonl");
				const lines = snapshotData.entries.map((entry: ThreadEntryRow) =>
					JSON.stringify({
						id: entry.id,
						conversationId: entry.conversation_id,
						kind: entry.kind,
						createdMs: entry.created_ms,
						payload: JSON.parse(entry.payload_json) as unknown,
					}),
				);
				const content = lines.length > 0 ? `${lines.join("\n")}\n` : "";
				yield* Effect.tryPromise({
					try: async () => {
						const handle = await open(
							transcriptPath,
							fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC,
							0o600,
						);
						try {
							await handle.writeFile(content, "utf8");
							await handle.sync();
						} finally {
							await handle.close();
						}
					},
					catch: (cause) => makeTaggedMaintError("storage", String(cause)),
				});
				return {
					operation: "owner-export",
					format: "jsonl",
					threadId,
					directory: outDir,
					transcriptPath,
					entriesCount: snapshotData.entries.length,
					transcriptSha256: sha256Hex(content),
				};
			}

			const archivePath = join(outDir, `${threadId}.hudson-archive`);
			const written = yield* moveExport.writeThreadArchiveFile(
				archivePath,
				{
					format: "hudson.thread-archive/1",
					threadId,
					accountId: snapshotData.meta.account_id,
					migrationId: spec.exportId,
					createdMs: now,
					from: {
						hostId: record.hostId,
						placementEpoch: snapshotData.meta.placement_epoch,
						writerEpoch,
					},
					schemaFloors: schemaInfo.schemaFloors,
					capabilities: schemaInfo.capabilities,
					members: [
						{
							name: "thread.sqlite",
							bytes: copy.bytes,
							sha256: copy.sha256,
						},
					],
				},
				new Map([["thread.sqlite", coldCopyPath]]),
			);

			return {
				operation: "owner-export",
				format: "archive",
				threadId,
				directory: outDir,
				archivePath: written.path,
				bytes: written.bytes,
				manifestSha256: written.manifestSha256,
			};
		}),
	);
}

export function executeSalvageOp(
	threadId: string,
	record: MaintSpawnRecord,
	env: NodeJS.ProcessEnv,
): Effect.Effect<Readonly<Record<string, unknown>>, unknown> {
	return Effect.gen(function* () {
		const spec = record.salvage;
		if (spec === undefined || !isAbsolute(spec.spoolParent)) {
			return yield* Effect.fail(
				makeTaggedMaintError("usage", "salvage requires absolute salvage.spoolParent."),
			);
		}
		const home = env.HUDSON_HOME;
		if (home === undefined || !isAbsolute(home)) {
			return yield* Effect.fail(
				makeTaggedMaintError("usage", "salvage requires absolute HUDSON_HOME."),
			);
		}

		const verifiedPaths = yield* Effect.tryPromise({
			try: async () => {
				const physicalHome = await realpath(home);
				const quarantineRoot = await realpath(join(physicalHome, "quarantine"));
				const source = await realpath(record.threadDir);
				const spool = await realpath(spec.spoolParent);
				const relQuarantine = relative(quarantineRoot, source);
				const relSpool = relative(physicalHome, spool);
				if (
					!relQuarantine ||
					relQuarantine.split(sep)[0] === ".." ||
					!relSpool ||
					relSpool.split(sep)[0] === ".." ||
					(basename(source) !== threadId && !basename(source).startsWith(`${threadId}-`))
				) {
					throw makeTaggedMaintError(
						"usage",
						"Salvage source or spool is outside the host recovery directories.",
					);
				}
				return { source, spool };
			},
			catch: (cause) =>
				cause instanceof Error ? cause : makeTaggedMaintError("storage", String(cause)),
		});

		const recovery = makeRecoveryService();
		const salvaged = yield* recovery.salvageQuarantinedThread(
			verifiedPaths.source,
			verifiedPaths.spool,
			{ expectedThreadId: threadId },
		);

		return {
			operation: "salvage",
			threadId,
			salvaged: true,
			inspectionDatabasePath: salvaged.inspectionDatabasePath,
			inspectionDatabaseSha256: salvaged.inspectionDatabaseSha256,
			recoveredEntries: salvaged.salvagedEntries.length,
			recoveredConversations: salvaged.salvagedConversations.length,
			notice: salvaged.recoveryNotice,
		};
	});
}

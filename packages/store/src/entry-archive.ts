import { Database } from "bun:sqlite";
import { constants as zlibConstants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { hexEncode, sha256 } from "@hudson/protocol/crypto";
import type { SqlValue } from "@hudson/shared/sql";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { StoreError } from "./errors.ts";
import type { ThreadEntryRow } from "./journal.ts";
import type { SqliteConnection, SqliteReadSyncTx, SqliteSyncTx } from "./sqlite.ts";

const ARCHIVE_DEFAULT_MIN_AGE_MS = 3_600_000;
const ARCHIVE_BATCH_MAX_ROWS = 128;
const ARCHIVE_BATCH_MAX_BYTES = 262_144;
const ARCHIVE_SEGMENT_MAX_DECODED_BYTES = 16 * 1024 * 1024;
const ARCHIVE_CAPABILITY_NAME = "hudson.archive.v1";

const ENTRY_ARCHIVE_DDL: readonly string[] = [
	"CREATE TABLE IF NOT EXISTS thread_entry_archive_segments (segment_id TEXT PRIMARY KEY, conversation_id INTEGER NOT NULL REFERENCES thread_conversations(id), min_entry_id INTEGER NOT NULL, max_entry_id INTEGER NOT NULL, row_count INTEGER NOT NULL CHECK (row_count >= 1), uncompressed_bytes INTEGER NOT NULL CHECK (uncompressed_bytes >= 0), compressed_bytes INTEGER NOT NULL CHECK (compressed_bytes >= 1), sha256 TEXT NOT NULL, codec TEXT NOT NULL DEFAULT 'zstd' CHECK (codec = 'zstd'), compression_level INTEGER NOT NULL DEFAULT 9 CHECK (compression_level = 9), payload_blob BLOB NOT NULL, created_ms INTEGER NOT NULL) STRICT, WITHOUT ROWID",
	"CREATE INDEX IF NOT EXISTS idx_entry_archive_conv_range ON thread_entry_archive_segments(conversation_id, min_entry_id, max_entry_id)",
	"CREATE TABLE IF NOT EXISTS thread_entry_archive_threads (conversation_id INTEGER PRIMARY KEY REFERENCES thread_conversations(id), anchor_entry_id INTEGER, welcome_entry_id INTEGER, archived_segments INTEGER NOT NULL DEFAULT 0, archived_rows INTEGER NOT NULL DEFAULT 0, updated_ms INTEGER NOT NULL) STRICT",
];

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

interface EntryArchiveSegmentMeta {
	readonly segmentId: string;
	readonly conversationId: number;
	readonly minEntryId: number;
	readonly maxEntryId: number;
	readonly rowCount: number;
	readonly uncompressedBytes: number;
	readonly compressedBytes: number;
	readonly sha256: string;
	readonly createdMs: number;
}

interface EntryArchiveRunResult {
	readonly segmentsCreated: number;
	readonly rowsArchived: number;
	readonly uncompressedBytes: number;
	readonly compressedBytes: number;
	readonly vacuumed: boolean;
}

interface EntryArchiveRehydrateResult {
	readonly segmentsRehydrated: number;
	readonly rowsRestored: number;
}

interface EntryArchiveStats {
	readonly segmentCount: number;
	readonly archivedRows: number;
	readonly uncompressedBytes: number;
	readonly compressedBytes: number;
}

interface EntryArchiveService {
	readonly archivePreCompactionEntries: (options?: {
		readonly conversationId?: number;
		readonly minAgeMs?: number;
		readonly maxBatches?: number;
		readonly incrementalVacuumPages?: number;
	}) => Effect.Effect<EntryArchiveRunResult, StoreError>;
	readonly readSegmentEntries: (
		segmentId: string,
	) => Effect.Effect<readonly ThreadEntryRow[], StoreError>;
	readonly queryArchivedEntries: (options: {
		readonly conversationId: number;
		readonly minEntryId?: number;
		readonly maxEntryId?: number;
		readonly limit?: number;
	}) => Effect.Effect<readonly ThreadEntryRow[], StoreError>;
	readonly rehydrateRange: (options?: {
		readonly conversationId?: number;
		readonly segmentIds?: readonly string[];
	}) => Effect.Effect<EntryArchiveRehydrateResult, StoreError>;
	readonly listSegments: (
		conversationId?: number,
	) => Effect.Effect<readonly EntryArchiveSegmentMeta[], StoreError>;
	readonly incrementalVacuum: (pages?: number) => Effect.Effect<boolean, StoreError>;
	readonly stats: () => Effect.Effect<EntryArchiveStats, StoreError>;
}

interface StoredSegmentRow {
	readonly segment_id: string;
	readonly conversation_id: number;
	readonly min_entry_id: number;
	readonly max_entry_id: number;
	readonly row_count: number;
	readonly uncompressed_bytes: number;
	readonly compressed_bytes: number;
	readonly sha256: string;
	readonly codec: string;
	readonly compression_level: number;
	readonly payload_blob: Uint8Array;
	readonly created_ms: number;
}

function ensureEntryArchiveTablesSync(tx: SqliteSyncTx): void {
	for (const ddl of ENTRY_ARCHIVE_DDL) tx.exec(ddl);
}

function hasArchiveTablesSync(tx: Pick<SqliteReadSyncTx, "get">): boolean {
	return (
		tx.get<{ name: string }>(
			"SELECT name FROM main.sqlite_schema WHERE type='table' AND name='thread_entry_archive_segments'",
		) !== undefined
	);
}

export function hasArchivedSegmentsSync(tx: SqliteReadSyncTx, conversationId?: number): boolean {
	if (!hasArchiveTablesSync(tx)) return false;
	return conversationId === undefined
		? tx.get("SELECT 1 FROM thread_entry_archive_segments LIMIT 1") !== undefined
		: tx.get(
				"SELECT 1 FROM thread_entry_archive_segments WHERE conversation_id=? LIMIT 1",
				conversationId,
			) !== undefined;
}

export function readArchivedEntryByIdSync(
	tx: SqliteReadSyncTx,
	entryId: number,
): ThreadEntryRow | undefined {
	if (!hasArchiveTablesSync(tx)) return undefined;
	for (const seg of tx.all<StoredSegmentRow>(
		"SELECT * FROM thread_entry_archive_segments WHERE min_entry_id<=? AND max_entry_id>=? ORDER BY min_entry_id ASC",
		entryId,
		entryId,
	)) {
		const hit = decompressAndVerifySegment(seg).find((r) => r.id === entryId);
		if (hit) return hit;
	}
	return undefined;
}

export function readArchivedWindowEntriesSync(
	tx: SqliteReadSyncTx,
	params: {
		readonly conversationId: number;
		readonly upperEntryId: number;
		readonly after: number;
		readonly direction: "before" | "after";
		readonly limit: number;
	},
): readonly ThreadEntryRow[] {
	if (!hasArchiveTablesSync(tx) || params.limit < 1) return [];
	const segments = tx.all<StoredSegmentRow>(
		`SELECT * FROM thread_entry_archive_segments WHERE conversation_id=? AND max_entry_id>? AND min_entry_id<=? ORDER BY min_entry_id ${params.direction === "before" ? "DESC" : "ASC"}`,
		params.conversationId,
		params.after,
		params.upperEntryId,
	);
	const out: ThreadEntryRow[] = [];
	for (const seg of segments) {
		const rows = decompressAndVerifySegment(seg);
		for (const row of params.direction === "before" ? [...rows].reverse() : rows) {
			if (row.id <= params.after || row.id > params.upperEntryId) continue;
			out.push(row);
			if (out.length >= params.limit) return out;
		}
	}
	return out;
}

function serializeArchiveRows(rows: readonly ThreadEntryRow[]): Uint8Array {
	const jsonl = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
	return utf8Encoder.encode(jsonl);
}

function parseArchiveRows(bytes: Uint8Array, expectedCount?: number): readonly ThreadEntryRow[] {
	const text = utf8Decoder.decode(bytes);
	const rows: ThreadEntryRow[] = [];
	for (const line of text.split("\n")) {
		if (line.length === 0) continue;
		const parsed = JSON.parse(line) as ThreadEntryRow;
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			!Number.isSafeInteger(parsed.id) ||
			!Number.isSafeInteger(parsed.conversation_id) ||
			typeof parsed.kind !== "string" ||
			typeof parsed.payload_json !== "string"
		) {
			throw new StoreError({
				code: "corrupt_archive_segment",
				message: "Archive segment contains malformed ThreadEntryRow JSONL",
			});
		}
		rows.push(parsed);
	}
	if (expectedCount !== undefined && rows.length !== expectedCount)
		throw new StoreError({
			code: "corrupt_archive_segment",
			message: `Archive segment row count mismatch (expected ${expectedCount}, got ${rows.length})`,
		});
	return rows;
}

function compressAndVerifySegmentZstd9(rows: readonly ThreadEntryRow[]): {
	readonly uncompressedBytes: number;
	readonly compressedBytes: number;
	readonly compressedSha256: string;
	readonly compressedBlob: Uint8Array<ArrayBuffer>;
} {
	if (rows.length === 0)
		throw new StoreError({
			code: "invalid_archive_segment",
			message: "Cannot compress an empty archive segment",
		});
	const raw = serializeArchiveRows(rows);
	if (raw.byteLength > ARCHIVE_SEGMENT_MAX_DECODED_BYTES)
		throw new StoreError({
			code: "archive_segment_too_large",
			message: `Archive segment uncompressed size ${raw.byteLength} exceeds ${ARCHIVE_SEGMENT_MAX_DECODED_BYTES} bytes`,
		});
	const rawHash = hexEncode(sha256(raw));
	const compressedBuf = zstdCompressSync(raw, {
		params: { [zlibConstants.ZSTD_c_compressionLevel]: 9 },
	});
	const compressed = new Uint8Array(new ArrayBuffer(compressedBuf.byteLength));
	compressed.set(compressedBuf);
	const roundTrip = new Uint8Array(
		zstdDecompressSync(compressed, { maxOutputLength: ARCHIVE_SEGMENT_MAX_DECODED_BYTES }),
	);
	if (roundTrip.byteLength !== raw.byteLength || hexEncode(sha256(roundTrip)) !== rawHash)
		throw new StoreError({
			code: "archive_roundtrip_failed",
			message: "zstd(9) archive round-trip verification failed",
		});
	const parsedRoundTrip = parseArchiveRows(roundTrip, rows.length);
	for (let i = 0; i < rows.length; i++) {
		if (parsedRoundTrip[i]?.id !== rows[i]?.id)
			throw new StoreError({
				code: "archive_roundtrip_failed",
				message: "zstd(9) archive round-trip entry sequence mismatch",
			});
	}
	return {
		uncompressedBytes: raw.byteLength,
		compressedBytes: compressed.byteLength,
		compressedSha256: hexEncode(sha256(compressed)),
		compressedBlob: compressed,
	};
}

function decompressAndVerifySegment(row: StoredSegmentRow): readonly ThreadEntryRow[] {
	if (row.codec !== "zstd" || row.compression_level !== 9)
		throw new StoreError({
			code: "unsupported_archive_codec",
			message: `Unsupported archive segment codec ${row.codec}(${row.compression_level})`,
		});
	if (
		row.uncompressed_bytes < 0 ||
		row.uncompressed_bytes > ARCHIVE_SEGMENT_MAX_DECODED_BYTES ||
		row.compressed_bytes <= 0
	)
		throw new StoreError({
			code: "corrupt_archive_segment",
			message: `Invalid archive segment byte metadata for ${row.segment_id}`,
		});
	const blob = new Uint8Array(row.payload_blob);
	if (blob.byteLength !== row.compressed_bytes)
		throw new StoreError({
			code: "corrupt_archive_segment",
			message: `Archive segment ${row.segment_id} compressed size mismatch`,
		});
	if (hexEncode(sha256(blob)) !== row.sha256)
		throw new StoreError({
			code: "corrupt_archive_segment",
			message: `Archive segment ${row.segment_id} SHA-256 verification failed`,
		});
	let decompressed: Uint8Array;
	try {
		decompressed = new Uint8Array(
			zstdDecompressSync(blob, {
				maxOutputLength: Math.max(
					1,
					Math.min(ARCHIVE_SEGMENT_MAX_DECODED_BYTES, row.uncompressed_bytes),
				),
			}),
		);
	} catch (error) {
		throw new StoreError({
			code: "corrupt_archive_segment",
			message: `Failed decompressing archive segment ${row.segment_id}: ${error instanceof Error ? error.message : String(error)}`,
			cause: error,
		});
	}
	if (decompressed.byteLength !== row.uncompressed_bytes)
		throw new StoreError({
			code: "corrupt_archive_segment",
			message: `Archive segment ${row.segment_id} uncompressed size mismatch`,
		});
	return parseArchiveRows(decompressed, row.row_count);
}

function selectPreservedAndEligibleIdsSync(
	tx: SqliteReadSyncTx,
	conversationId: number,
	cutoffMs: number,
): {
	readonly welcomeEntryId: number | null;
	readonly anchorEntryId: number | null;
	readonly rows: readonly ThreadEntryRow[];
} {
	const latestCompaction = tx.get<{ readonly id: number }>(
		`SELECT id FROM thread_entries
		 WHERE conversation_id = ? AND kind = 'compaction'
		 ORDER BY id DESC LIMIT 1`,
		conversationId,
	);
	if (!latestCompaction) {
		return { welcomeEntryId: null, anchorEntryId: null, rows: [] };
	}
	const welcome = tx.get<{ readonly id: number }>(
		`SELECT id FROM thread_entries
		 WHERE conversation_id = ? AND kind IN ('system', 'user')
		 ORDER BY id ASC LIMIT 1`,
		conversationId,
	);
	const anchor = tx.get<{ readonly id: number }>(
		`SELECT id FROM thread_entries
		 WHERE conversation_id = ? AND id < ? AND kind = 'user'
		 ORDER BY id DESC LIMIT 1`,
		conversationId,
		latestCompaction.id,
	);
	const preserved = new Set<number>([latestCompaction.id]);
	if (welcome) preserved.add(welcome.id);
	if (anchor) preserved.add(anchor.id);

	const fkRefs = tx.all<{ readonly id: number }>(
		`SELECT placed_entry_id AS id FROM thread_submissions WHERE placed_entry_id IS NOT NULL
		 UNION
		 SELECT settled_answer_entry_id AS id FROM thread_submissions WHERE settled_answer_entry_id IS NOT NULL
		 UNION
		 SELECT parent_entry_id AS id FROM thread_branches WHERE parent_entry_id IS NOT NULL
		 UNION
		 SELECT parent_entry_id AS id FROM thread_conversations WHERE parent_entry_id IS NOT NULL
		 UNION
		 SELECT head_entry_id AS id FROM thread_entries WHERE head_entry_id IS NOT NULL AND id >= ?
		 UNION
		 SELECT entry_id AS id FROM thread_blob_refs`,
		latestCompaction.id,
	);
	for (const ref of fkRefs) preserved.add(ref.id);

	const candidates = tx.all<ThreadEntryRow>(
		`SELECT * FROM thread_entries
		 WHERE conversation_id = ?
		   AND id < ?
		   AND created_ms <= ?
		 ORDER BY id ASC
		 LIMIT ?`,
		conversationId,
		latestCompaction.id,
		cutoffMs,
		ARCHIVE_BATCH_MAX_ROWS * 4,
	);

	const selected: ThreadEntryRow[] = [];
	let approxBytes = 0;
	for (const row of candidates) {
		if (preserved.has(row.id)) continue;
		const rowBytes = Buffer.byteLength(row.payload_json, "utf8") + 128;
		if (
			selected.length > 0 &&
			(selected.length >= ARCHIVE_BATCH_MAX_ROWS ||
				approxBytes + rowBytes > ARCHIVE_BATCH_MAX_BYTES)
		) {
			break;
		}
		selected.push(row);
		approxBytes += rowBytes;
		if (selected.length >= ARCHIVE_BATCH_MAX_ROWS) break;
	}

	return {
		welcomeEntryId: welcome?.id ?? null,
		anchorEntryId: anchor?.id ?? null,
		rows: selected,
	};
}

interface ArchiveSyncTx {
	readonly get: <T extends object = Record<string, unknown>>(
		sql: string,
		...params: SqlValue[]
	) => T | undefined;
	readonly run: (sql: string, ...params: SqlValue[]) => unknown;
}

function updateArchiveCapabilitySync(tx: ArchiveSyncTx): void {
	const count =
		tx.get<{ readonly cnt: number }>("SELECT COUNT(*) AS cnt FROM thread_entry_archive_segments")
			?.cnt ?? 0;
	if (count > 0)
		tx.run(
			"INSERT OR REPLACE INTO thread_capabilities(name, min_version) VALUES(?, 1)",
			ARCHIVE_CAPABILITY_NAME,
		);
	else tx.run("DELETE FROM thread_capabilities WHERE name = ?", ARCHIVE_CAPABILITY_NAME);
}

function toSegmentMeta(row: StoredSegmentRow): EntryArchiveSegmentMeta {
	return {
		segmentId: row.segment_id,
		conversationId: row.conversation_id,
		minEntryId: row.min_entry_id,
		maxEntryId: row.max_entry_id,
		rowCount: row.row_count,
		uncompressedBytes: row.uncompressed_bytes,
		compressedBytes: row.compressed_bytes,
		sha256: row.sha256,
		createdMs: row.created_ms,
	};
}

export function makeEntryArchive(connection: SqliteConnection): EntryArchiveService {
	const mapErr = (error: unknown, fallback: string): StoreError =>
		error instanceof StoreError
			? error
			: new StoreError({
					code: "archive_failed",
					message: `${fallback}: ${error instanceof Error ? error.message : String(error)}`,
					cause: error,
				});

	const incrementalVacuum: EntryArchiveService["incrementalVacuum"] = (pages = 64) =>
		Effect.try({
			try: () => {
				if (connection.isClosed()) return false;
				connection.rawDatabase.exec(
					`PRAGMA incremental_vacuum(${Math.max(1, Math.min(4096, Math.trunc(pages)))})`,
				);
				return true;
			},
			catch: (error) => mapErr(error, "PRAGMA incremental_vacuum failed"),
		});

	const archivePreCompactionEntries: EntryArchiveService["archivePreCompactionEntries"] = (
		options,
	) =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			const minAgeMs = options?.minAgeMs ?? ARCHIVE_DEFAULT_MIN_AGE_MS;
			const maxBatches = Math.max(1, options?.maxBatches ?? 16);
			const cutoffMs = nowMs - minAgeMs;

			let segmentsCreated = 0;
			let rowsArchived = 0;
			let uncompressedBytes = 0;
			let compressedBytes = 0;

			for (let batch = 0; batch < maxBatches; batch++) {
				const plan = yield* connection
					.readQueryOnly((tx) => {
						const convIds =
							options?.conversationId !== undefined
								? [options.conversationId]
								: tx
										.all<{ readonly id: number }>("SELECT id FROM thread_conversations ORDER BY id")
										.map((r) => r.id);
						for (const convId of convIds) {
							const picked = selectPreservedAndEligibleIdsSync(tx, convId, cutoffMs);
							if (picked.rows.length > 0) {
								return { conversationId: convId, ...picked };
							}
						}
						return undefined;
					})
					.pipe(Effect.mapError((e) => mapErr(e, "Failed scanning entries for archival")));

				if (!plan || plan.rows.length === 0) break;

				// invariant(05-compaction-spec §4.3): run zstd(9) compression and round-trip decompression verification strictly off the SQLite writer lock before deleting hot rows.
				const compressed = yield* Effect.try({
					try: () => compressAndVerifySegmentZstd9(plan.rows),
					catch: (error) => mapErr(error, "Failed compressing entry archive segment"),
				});

				const firstId = plan.rows[0]?.id ?? 0;
				const lastId = plan.rows[plan.rows.length - 1]?.id ?? 0;
				const segmentId = `seg_${plan.conversationId}_${firstId}_${lastId}_${compressed.compressedSha256.slice(0, 12)}`;
				const expectedIds = plan.rows.map((r) => r.id);

				const committed = yield* connection
					.withDurableCommit((tx) => {
						ensureEntryArchiveTablesSync(tx);
						const existing = tx.get<{ readonly segment_id: string }>(
							"SELECT segment_id FROM thread_entry_archive_segments WHERE segment_id = ?",
							segmentId,
						);
						if (existing) return false;
						const placeholders = expectedIds.map(() => "?").join(", ");
						const presentCount =
							tx.get<{ readonly cnt: number }>(
								`SELECT COUNT(*) AS cnt FROM thread_entries WHERE conversation_id = ? AND id IN (${placeholders})`,
								plan.conversationId,
								...expectedIds,
							)?.cnt ?? 0;
						if (presentCount !== expectedIds.length) return false;
						tx.run(
							"INSERT INTO thread_entry_archive_segments(segment_id,conversation_id,min_entry_id,max_entry_id,row_count,uncompressed_bytes,compressed_bytes,sha256,codec,compression_level,payload_blob,created_ms) VALUES(?,?,?,?,?,?,?,?,'zstd',9,?,?)",
							segmentId,
							plan.conversationId,
							firstId,
							lastId,
							plan.rows.length,
							compressed.uncompressedBytes,
							compressed.compressedBytes,
							compressed.compressedSha256,
							compressed.compressedBlob,
							nowMs,
						);
						tx.run(
							"INSERT INTO thread_entry_archive_threads(conversation_id,anchor_entry_id,welcome_entry_id,archived_segments,archived_rows,updated_ms) VALUES(?,?,?,1,?,?) ON CONFLICT(conversation_id) DO UPDATE SET anchor_entry_id=COALESCE(excluded.anchor_entry_id,thread_entry_archive_threads.anchor_entry_id),welcome_entry_id=COALESCE(excluded.welcome_entry_id,thread_entry_archive_threads.welcome_entry_id),archived_segments=thread_entry_archive_threads.archived_segments+1,archived_rows=thread_entry_archive_threads.archived_rows+excluded.archived_rows,updated_ms=excluded.updated_ms",
							plan.conversationId,
							plan.anchorEntryId,
							plan.welcomeEntryId,
							plan.rows.length,
							nowMs,
						);
						tx.run(
							`DELETE FROM thread_entries WHERE conversation_id = ? AND id IN (${placeholders})`,
							plan.conversationId,
							...expectedIds,
						);
						updateArchiveCapabilitySync(tx);
						return true;
					})
					.pipe(Effect.mapError((e) => mapErr(e, "Failed committing entry archive segment")));

				if (!committed) break;
				segmentsCreated += 1;
				rowsArchived += plan.rows.length;
				uncompressedBytes += compressed.uncompressedBytes;
				compressedBytes += compressed.compressedBytes;
			}

			const vacuumPages = options?.incrementalVacuumPages ?? 64;
			const vacuumed =
				rowsArchived > 0 && vacuumPages > 0
					? yield* incrementalVacuum(vacuumPages).pipe(Effect.orElseSucceed(() => false))
					: false;
			return { segmentsCreated, rowsArchived, uncompressedBytes, compressedBytes, vacuumed };
		});

	const readSegmentEntries: EntryArchiveService["readSegmentEntries"] = (segmentId) =>
		connection
			.readQueryOnly((tx) =>
				hasArchiveTablesSync(tx)
					? tx.get<StoredSegmentRow>(
							"SELECT * FROM thread_entry_archive_segments WHERE segment_id = ?",
							segmentId,
						)
					: undefined,
			)
			.pipe(
				Effect.mapError((e) => mapErr(e, "Failed reading archive segment")),
				Effect.flatMap((row) =>
					row
						? Effect.try({
								try: () => decompressAndVerifySegment(row),
								catch: (e) => mapErr(e, "Failed verifying archive segment"),
							})
						: Effect.fail(
								new StoreError({
									code: "missing_archive_segment",
									message: `Archive segment not found: ${segmentId}`,
								}),
							),
				),
			);

	const queryArchivedEntries: EntryArchiveService["queryArchivedEntries"] = (options) =>
		connection
			.readQueryOnly((tx) =>
				hasArchiveTablesSync(tx)
					? tx.all<StoredSegmentRow>(
							"SELECT * FROM thread_entry_archive_segments WHERE conversation_id=? AND (? IS NULL OR max_entry_id>=?) AND (? IS NULL OR min_entry_id<=?) ORDER BY min_entry_id ASC",
							options.conversationId,
							options.minEntryId ?? null,
							options.minEntryId ?? null,
							options.maxEntryId ?? null,
							options.maxEntryId ?? null,
						)
					: ([] as StoredSegmentRow[]),
			)
			.pipe(
				Effect.mapError((e) => mapErr(e, "Failed querying archive segments")),
				Effect.flatMap((segments) =>
					Effect.try({
						try: () => {
							const out: ThreadEntryRow[] = [];
							const limit = options.limit ?? Number.MAX_SAFE_INTEGER;
							for (const seg of segments) {
								for (const row of decompressAndVerifySegment(seg)) {
									if (options.minEntryId !== undefined && row.id < options.minEntryId) continue;
									if (options.maxEntryId !== undefined && row.id > options.maxEntryId) continue;
									out.push(row);
									if (out.length >= limit) return out;
								}
							}
							return out;
						},
						catch: (e) => mapErr(e, "Failed decompressing archived entries"),
					}),
				),
			);

	const rehydrateRange: EntryArchiveService["rehydrateRange"] = (options) =>
		Effect.gen(function* () {
			const segments = yield* connection
				.readQueryOnly((tx) => {
					if (!hasArchiveTablesSync(tx)) return [] as StoredSegmentRow[];
					if (options?.segmentIds?.length) {
						return tx.all<StoredSegmentRow>(
							`SELECT * FROM thread_entry_archive_segments WHERE segment_id IN (${options.segmentIds.map(() => "?").join(",")}) ORDER BY min_entry_id ASC`,
							...options.segmentIds,
						);
					}
					return options?.conversationId !== undefined
						? tx.all<StoredSegmentRow>(
								"SELECT * FROM thread_entry_archive_segments WHERE conversation_id = ? ORDER BY min_entry_id ASC",
								options.conversationId,
							)
						: tx.all<StoredSegmentRow>(
								"SELECT * FROM thread_entry_archive_segments ORDER BY min_entry_id ASC",
							);
				})
				.pipe(Effect.mapError((e) => mapErr(e, "Failed loading archive segments for rehydration")));
			if (segments.length === 0) return { segmentsRehydrated: 0, rowsRestored: 0 };
			const decoded = yield* Effect.try({
				try: () => segments.map((seg) => ({ segment: seg, rows: decompressAndVerifySegment(seg) })),
				catch: (e) => mapErr(e, "Failed verifying archive segments for rehydration"),
			});
			const nowMs = yield* Clock.currentTimeMillis;
			return yield* connection
				.withDurableCommit((tx) => {
					ensureEntryArchiveTablesSync(tx);
					return rehydrateSegmentsInTxSync(tx, decoded, nowMs);
				})
				.pipe(Effect.mapError((e) => mapErr(e, "Failed committing rehydrated entries")));
		});

	const listSegments: EntryArchiveService["listSegments"] = (conversationId) =>
		connection
			.readQueryOnly((tx) => {
				if (!hasArchiveTablesSync(tx)) return [] as EntryArchiveSegmentMeta[];
				return (
					conversationId !== undefined
						? tx.all<StoredSegmentRow>(
								"SELECT * FROM thread_entry_archive_segments WHERE conversation_id = ? ORDER BY min_entry_id ASC",
								conversationId,
							)
						: tx.all<StoredSegmentRow>(
								"SELECT * FROM thread_entry_archive_segments ORDER BY conversation_id ASC, min_entry_id ASC",
							)
				).map(toSegmentMeta);
			})
			.pipe(Effect.mapError((e) => mapErr(e, "Failed listing archive segments")));

	const stats: EntryArchiveService["stats"] = () =>
		connection
			.readQueryOnly((tx) => {
				if (!hasArchiveTablesSync(tx))
					return { segmentCount: 0, archivedRows: 0, uncompressedBytes: 0, compressedBytes: 0 };
				const r = tx.get<{
					cnt: number | null;
					rows: number | null;
					raw: number | null;
					comp: number | null;
				}>(
					"SELECT COUNT(*) AS cnt,COALESCE(SUM(row_count),0) AS rows,COALESCE(SUM(uncompressed_bytes),0) AS raw,COALESCE(SUM(compressed_bytes),0) AS comp FROM thread_entry_archive_segments",
				);
				return {
					segmentCount: r?.cnt ?? 0,
					archivedRows: r?.rows ?? 0,
					uncompressedBytes: r?.raw ?? 0,
					compressedBytes: r?.comp ?? 0,
				};
			})
			.pipe(Effect.mapError((e) => mapErr(e, "Failed reading archive stats")));

	return {
		archivePreCompactionEntries,
		readSegmentEntries,
		queryArchivedEntries,
		rehydrateRange,
		listSegments,
		incrementalVacuum,
		stats,
	};
}

function rehydrateSegmentsInTxSync(
	tx: ArchiveSyncTx,
	decoded: readonly {
		readonly segment: StoredSegmentRow;
		readonly rows: readonly ThreadEntryRow[];
	}[],
	nowMs: number,
): EntryArchiveRehydrateResult {
	let segmentsRehydrated = 0;
	let rowsRestored = 0;
	for (const item of decoded) {
		if (
			!tx.get(
				"SELECT segment_id FROM thread_entry_archive_segments WHERE segment_id=?",
				item.segment.segment_id,
			)
		)
			continue;
		for (const r of item.rows) {
			tx.run(
				"INSERT OR IGNORE INTO thread_entries(id,conversation_id,commit_seq,kind,head_entry_id,turn_id,by_task_id,created_ms,payload_json,search_text) VALUES(?,?,?,?,?,?,?,?,?,?)",
				r.id,
				r.conversation_id,
				r.commit_seq,
				r.kind,
				r.head_entry_id,
				r.turn_id,
				r.by_task_id,
				r.created_ms,
				r.payload_json,
				r.search_text,
			);
			rowsRestored += 1;
		}
		tx.run("DELETE FROM thread_entry_archive_segments WHERE segment_id=?", item.segment.segment_id);
		tx.run(
			"UPDATE thread_entry_archive_threads SET archived_segments=MAX(0,archived_segments-1),archived_rows=MAX(0,archived_rows-?),updated_ms=? WHERE conversation_id=?",
			item.rows.length,
			nowMs,
			item.segment.conversation_id,
		);
		segmentsRehydrated += 1;
	}
	if (segmentsRehydrated > 0) {
		if (tx.get("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='thread_fts'"))
			tx.run("INSERT INTO thread_fts(thread_fts) VALUES ('rebuild')");
		updateArchiveCapabilitySync(tx);
	}
	return { segmentsRehydrated, rowsRestored };
}

export function runArchiveMaintenanceBatch(
	connection: SqliteConnection,
	options?: Parameters<EntryArchiveService["archivePreCompactionEntries"]>[0],
): Effect.Effect<EntryArchiveRunResult, StoreError> {
	return makeEntryArchive(connection).archivePreCompactionEntries(options);
}
export function rehydrateStagedArchiveFileSync(
	sqlitePath: string,
	nowMs = 0,
): EntryArchiveRehydrateResult {
	const db = new Database(sqlitePath, { readwrite: true });
	try {
		if (
			!db
				.query(
					"SELECT name FROM main.sqlite_schema WHERE type='table' AND name='thread_entry_archive_segments'",
				)
				.get()
		)
			return { segmentsRehydrated: 0, rowsRestored: 0 };
		const segments = db
			.query<StoredSegmentRow, []>(
				"SELECT * FROM thread_entry_archive_segments ORDER BY min_entry_id ASC",
			)
			.all();
		if (segments.length === 0) return { segmentsRehydrated: 0, rowsRestored: 0 };
		const decoded = segments.map((seg) => ({
			segment: seg,
			rows: decompressAndVerifySegment(seg),
		}));
		const adapter: ArchiveSyncTx = {
			get: <T extends object>(sql: string, ...p: SqlValue[]) =>
				db.query<T, SqlValue[]>(sql).get(...p) ?? undefined,
			run: (sql, ...p) => db.query<unknown, SqlValue[]>(sql).run(...p),
		};
		return db.transaction(() => rehydrateSegmentsInTxSync(adapter, decoded, nowMs))();
	} finally {
		db.close();
	}
}

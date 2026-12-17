import { Database, constants as sqliteConstants } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	fsyncSync,
	lstatSync,
	openSync,
	readSync,
	unlinkSync,
} from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { InspectorPage, LogPlacement } from "@hudson/protocol/frontstage";
import { isCompiledBinaryUrl } from "@hudson/shared/worker-entry";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import {
	FutureSchemaVersionError,
	IsolatedReaderError,
	UnsupportedCapabilityError,
} from "./errors.ts";
import { assertPrivateDirectorySync } from "./fs.ts";
import { HistoryReply, HistoryScope, scopedHistory } from "./history.ts";
import {
	SUPPORTED_THREAD_CAPABILITIES,
	SUPPORTED_THREAD_SCHEMA_VERSION,
	type VerifiedSchemaInfo,
	verifySchemaReadable,
} from "./schema-v1.ts";

export const READER_CHILD_FLAG = "--hudson-sqlite-reader";

const REQUIRED_MEMORY_TABLES: readonly string[] = Object.freeze([
	"mem_meta",
	"mem_entry",
	"mem_source",
	"mem_op",
	"mem_exclusion",
	"mem_forget",
	"mem_forget_target",
	"mem_forget_ack",
	"mem_salience",
	"mem_page",
	"mem_page_line",
	"mem_page_link",
	"mem_dream_briefing",
	"mem_mirror_state",
	"mem_private_read",
	"mem_watermark",
	"mem_coverage",
	"mem_activity",
	"mem_fts",
	"mem_page_fts",
]);

const QuickCheckReplySchema = Schema.Union([
	Schema.Struct({ kind: Schema.Literal("ok") }),
	Schema.Struct({ kind: Schema.Literal("damaged"), code: Schema.String }),
	Schema.Struct({ kind: Schema.Literal("unavailable"), code: Schema.String }),
]);

export type QuickCheckReply = Schema.Schema.Type<typeof QuickCheckReplySchema>;

export interface SnapshotReply {
	readonly stagedPath: string;
	readonly bytes: number;
	readonly sha256: string;
	readonly estimatedBytes: bigint;
}

const MemoryHealthReplySchema = Schema.Struct({
	integrity: Schema.Literals(["ok", "corrupt", "unknown"]),
	hasMemory: Schema.Boolean,
	ftsOk: Schema.Boolean,
	stuckForgets: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
	conflicts: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
	pendingSalience: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
	missingTables: Schema.optionalKey(Schema.Array(Schema.String)),
});

export type MemoryHealthReply = Schema.Schema.Type<typeof MemoryHealthReplySchema>;

const SchemaComponentRowSchema = Schema.Struct({
	component: Schema.String,
	version: Schema.Int,
	min_reader_version: Schema.Int,
});

const SchemaCapabilityRowSchema = Schema.Struct({
	name: Schema.String,
	min_version: Schema.Int,
});

const VerifiedSchemaInfoSchema = Schema.Struct({
	schemaVersion: Schema.Int,
	minReaderVersion: Schema.Int,
	components: Schema.Array(SchemaComponentRowSchema),
	capabilities: Schema.Array(SchemaCapabilityRowSchema),
});

const InspectedThreadMetaSummarySchema = Schema.Struct({
	threadId: Schema.String,
	writerEpoch: Schema.Int,
	placementEpoch: Schema.Int,
	placementState: Schema.String,
	cleanClose: Schema.Boolean,
	openCount: Schema.Int,
	activeConversationId: Schema.Int,
	nextCommitSeq: Schema.Int,
});

export type InspectedThreadMetaSummary = Schema.Schema.Type<
	typeof InspectedThreadMetaSummarySchema
>;

const InspectSchemaReplySchema = Schema.Union([
	Schema.Struct({
		ok: Schema.Literal(true),
		schema: VerifiedSchemaInfoSchema,
		meta: Schema.optionalKey(InspectedThreadMetaSummarySchema),
	}),
	Schema.Struct({
		ok: Schema.Literal(false),
		reason: Schema.Literals([
			"future_schema_version",
			"unsupported_capability",
			"unexpected_schema_object",
			"missing_schema",
			"wal_not_checkpointed",
			"error",
		]),
		message: Schema.String,
		component: Schema.optionalKey(Schema.String),
		minReaderVersion: Schema.optionalKey(Schema.Number),
		supportedVersion: Schema.optionalKey(Schema.Number),
		capability: Schema.optionalKey(Schema.String),
		minVersion: Schema.optionalKey(Schema.Number),
	}),
]);

export type InspectSchemaReply = Schema.Schema.Type<typeof InspectSchemaReplySchema>;

export type IsolatedReaderRequest =
	| {
			readonly operation: "owner_log";
			readonly databasePath: string;
			readonly placement: LogPlacement;
			readonly timeoutMs?: number;
			readonly signal?: AbortSignal;
	  }
	| {
			readonly operation: "scoped_history";
			readonly databasePath: string;
			readonly scope: typeof HistoryScope.Type;
			readonly timeoutMs?: number;
			readonly signal?: AbortSignal;
	  }
	| {
			readonly operation: "scoped_history_batch";
			readonly databasePath: string;
			readonly scopes: readonly (typeof HistoryScope.Type)[];
			readonly timeoutMs?: number;
			readonly signal?: AbortSignal;
	  }
	| {
			readonly operation: "quick_check";
			readonly databasePath: string;
			readonly immutable?: boolean;
			readonly timeoutMs?: number;
			readonly signal?: AbortSignal;
	  }
	| {
			readonly operation: "snapshot";
			readonly databasePath: string;
			readonly stagedPath?: string;
			readonly prepareStaging?: (
				estimatedBytes: bigint,
			) => Effect.Effect<string, IsolatedReaderError>;
			readonly durable?: boolean;
			readonly immutable?: boolean;
			readonly timeoutMs?: number;
			readonly signal?: AbortSignal;
	  }
	| {
			readonly operation: "memory_health";
			readonly databasePath: string;
			readonly immutable?: boolean;
			readonly stuckCutoff?: number;
			readonly timeoutMs?: number;
			readonly signal?: AbortSignal;
	  }
	| {
			readonly operation: "inspect_schema";
			readonly databasePath: string;
			readonly immutable?: boolean;
			readonly supportedVersion?: number;
			readonly supportedCapabilities?: Readonly<Record<string, number>>;
			readonly timeoutMs?: number;
			readonly signal?: AbortSignal;
	  };

export type IsolatedReaderReply =
	| { readonly operation: "owner_log"; readonly result: InspectorPage }
	| { readonly operation: "scoped_history"; readonly result: typeof HistoryReply.Type }
	| {
			readonly operation: "scoped_history_batch";
			readonly result: readonly (typeof HistoryReply.Type)[];
	  }
	| { readonly operation: "quick_check"; readonly result: QuickCheckReply }
	| { readonly operation: "snapshot"; readonly result: SnapshotReply }
	| { readonly operation: "memory_health"; readonly result: MemoryHealthReply }
	| { readonly operation: "inspect_schema"; readonly result: InspectSchemaReply };

export interface IsolatedReaderService {
	readonly quickCheck: (request: {
		readonly databasePath: string;
		readonly immutable?: boolean;
		readonly timeoutMs?: number;
		readonly signal?: AbortSignal;
	}) => Effect.Effect<QuickCheckReply, IsolatedReaderError>;
	readonly snapshot: (request: {
		readonly databasePath: string;
		readonly stagedPath?: string;
		readonly prepareStaging?: (
			estimatedBytes: bigint,
		) => Effect.Effect<string, IsolatedReaderError>;
		readonly durable?: boolean;
		readonly immutable?: boolean;
		readonly timeoutMs?: number;
		readonly signal?: AbortSignal;
	}) => Effect.Effect<SnapshotReply, IsolatedReaderError>;
	readonly memoryHealth: (request: {
		readonly databasePath: string;
		readonly immutable?: boolean;
		readonly stuckCutoff?: number;
		readonly timeoutMs?: number;
		readonly signal?: AbortSignal;
	}) => Effect.Effect<MemoryHealthReply, IsolatedReaderError>;
	readonly inspectSchema: (request: {
		readonly databasePath: string;
		readonly immutable?: boolean;
		readonly supportedVersion?: number;
		readonly supportedCapabilities?: Readonly<Record<string, number>>;
		readonly timeoutMs?: number;
		readonly signal?: AbortSignal;
	}) => Effect.Effect<InspectSchemaReply, IsolatedReaderError>;
	readonly run: (
		request: IsolatedReaderRequest,
	) => Effect.Effect<IsolatedReaderReply, IsolatedReaderError>;
}

export class IsolatedReader extends Context.Service<IsolatedReader, IsolatedReaderService>()(
	"@hudson/store/IsolatedReader",
) {}

interface ChildWireRequest {
	readonly placement?: LogPlacement;
	readonly scope?: typeof HistoryScope.Type;
	readonly scopes?: readonly (typeof HistoryScope.Type)[];
	readonly operation:
		| "owner_log"
		| "scoped_history"
		| "scoped_history_batch"
		| "quick_check"
		| "snapshot"
		| "memory_health"
		| "inspect_schema";
	readonly databasePath: string;
	readonly durable?: boolean;
	readonly immutable?: boolean;
	readonly stuckCutoff?: number;
	readonly supportedVersion?: number;
	readonly supportedCapabilities?: Readonly<Record<string, number>>;
}

const SizeFrameSchema = Schema.Struct({
	kind: Schema.Literal("size"),
	bytes: Schema.String.pipe(Schema.check(Schema.isPattern(/^\d+$/u))),
});

const VerifiedFrameSchema = Schema.Struct({
	kind: Schema.Literal("verified"),
	bytes: Schema.Int.pipe(Schema.check(Schema.isGreaterThanOrEqualTo(0))),
	sha256: Schema.String.pipe(Schema.check(Schema.isPattern(/^[0-9a-f]{64}$/u))),
});

const HistoryBatchScopes = Schema.Array(HistoryScope).check(
	Schema.isMinLength(1),
	Schema.isMaxLength(32),
);
const HistoryBatchReply = Schema.Array(HistoryReply);
const decodeQuickCheckReply = Schema.decodeUnknownSync(QuickCheckReplySchema);
const decodeMemoryHealthReply = Schema.decodeUnknownSync(MemoryHealthReplySchema);
const decodeInspectSchemaReply = Schema.decodeUnknownSync(InspectSchemaReplySchema);
const decodeSizeFrame = Schema.decodeUnknownSync(SizeFrameSchema);
const decodeVerifiedFrame = Schema.decodeUnknownSync(VerifiedFrameSchema);

function cleanupStagedArtifactsSync(stagedPath: string): void {
	for (const candidate of [
		stagedPath,
		`${stagedPath}-journal`,
		`${stagedPath}-wal`,
		`${stagedPath}-shm`,
	]) {
		try {
			unlinkSync(candidate);
		} catch {
			// invariant(01-effect-v4-core-layers-protocol-store §Store): best-effort cleanup of staged snapshot and SQLite companions on failure or abort.
		}
	}
}

function validateStagingTargetSync(stagedPath: string): void {
	if (!stagedPath) {
		throw new Error("Snapshot stagedPath must be non-empty");
	}
	assertPrivateDirectorySync(dirname(stagedPath));
	const existing = lstatSync(stagedPath, { throwIfNoEntry: false });
	if (existing) {
		if (existing.isSymbolicLink()) {
			throw new Error(`Refusing to stage snapshot onto symbolic link: ${stagedPath}`);
		}
		throw new Error(`Snapshot staging target already exists: ${stagedPath}`);
	}
}

function hashFileAndVerifyPrivateSync(
	path: string,
	expectedBytes: number,
	expectedSha256: string,
): void {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) {
		throw new IsolatedReaderError({
			operation: "snapshot",
			code: "digest_mismatch",
			message: `Staged snapshot file is missing after child exit: ${path}`,
		});
	}
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new IsolatedReaderError({
			operation: "snapshot",
			code: "digest_mismatch",
			message: `Staged snapshot is not a regular file: ${path}`,
		});
	}
	if (stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600) {
		throw new IsolatedReaderError({
			operation: "snapshot",
			code: "digest_mismatch",
			message: `Staged snapshot has invalid owner or mode 0${(stat.mode & 0o7777).toString(8)}: ${path}`,
		});
	}
	if (stat.size !== expectedBytes) {
		throw new IsolatedReaderError({
			operation: "snapshot",
			code: "digest_mismatch",
			message: `Staged snapshot size ${stat.size} does not match reported ${expectedBytes}`,
		});
	}

	const fd = openSync(path, "r");
	let bytes = 0;
	const hash = createHash("sha256");
	try {
		const buffer = Buffer.allocUnsafe(1024 * 1024);
		for (let count = readSync(fd, buffer); count > 0; count = readSync(fd, buffer)) {
			hash.update(buffer.subarray(0, count));
			bytes += count;
		}
	} finally {
		closeSync(fd);
	}
	const actualSha256 = hash.digest("hex");
	if (bytes !== expectedBytes || actualSha256 !== expectedSha256) {
		throw new IsolatedReaderError({
			operation: "snapshot",
			code: "digest_mismatch",
			message: `Staged snapshot digest/size verification failed (expected ${expectedSha256}/${expectedBytes}, observed ${actualSha256}/${bytes})`,
		});
	}
}

function hasNonEmptySidecarSync(databasePath: string): boolean {
	const walStat = lstatSync(`${databasePath}-wal`, { throwIfNoEntry: false });
	if (walStat !== undefined && walStat.size > 0) return true;
	const journalStat = lstatSync(`${databasePath}-journal`, { throwIfNoEntry: false });
	return journalStat !== undefined && journalStat.size > 0;
}

function resolveInitialImmutable(immutable: boolean | undefined): boolean {
	return immutable === true;
}

function openSourceInChild(databasePath: string, immutable: boolean): Database {
	if (!immutable) {
		const db = new Database(databasePath, { readonly: true, strict: true });
		db.exec("PRAGMA busy_timeout = 5000");
		return db;
	}
	const uri = pathToFileURL(databasePath);
	uri.searchParams.set("immutable", "1");
	return new Database(
		uri.href,
		sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
	);
}

function configureChildReaderPragmas(db: Database): void {
	db.exec("PRAGMA trusted_schema = OFF; PRAGMA cell_size_check = ON");
	const trusted = db.query("PRAGMA trusted_schema").values()[0]?.[0];
	const cellSize = db.query("PRAGMA cell_size_check").values()[0]?.[0];
	if (trusted !== 0 || cellSize !== 1) {
		throw new Error(
			`Reader failed to enforce safety pragmas (trusted_schema=${String(trusted)}, cell_size_check=${String(cellSize)})`,
		);
	}
}

function sqliteErrorCode(error: unknown): string {
	let current: unknown = error;
	const visited = new Set<unknown>();
	while (current !== undefined && current !== null && !visited.has(current)) {
		visited.add(current);
		if (current instanceof Error && "code" in current && typeof current.code === "string") {
			if (/^SQLITE_[A-Z_]+$/u.test(current.code)) return current.code;
		}
		if (typeof current === "object" && "cause" in current) {
			current = (current as { readonly cause?: unknown }).cause;
		} else {
			break;
		}
	}
	return "reader_error";
}

function canFallbackToImmutable(
	databasePath: string,
	immutable: boolean | undefined,
	usedImmutable: boolean,
	error: unknown,
): boolean {
	return (
		!usedImmutable &&
		immutable !== false &&
		sqliteErrorCode(error) === "SQLITE_CANTOPEN" &&
		lstatSync(databasePath, { throwIfNoEntry: false }) !== undefined &&
		!hasNonEmptySidecarSync(databasePath)
	);
}

function withChildSource<A>(
	databasePath: string,
	immutable: boolean | undefined,
	run: (source: Database) => A,
): A {
	const initialImmutable = resolveInitialImmutable(immutable);
	let source: Database | undefined;
	try {
		source = openSourceInChild(databasePath, initialImmutable);
		configureChildReaderPragmas(source);
		return run(source);
	} catch (error) {
		source?.close();
		source = undefined;
		if (canFallbackToImmutable(databasePath, immutable, initialImmutable, error)) {
			source = openSourceInChild(databasePath, true);
			configureChildReaderPragmas(source);
			return run(source);
		}
		throw error;
	} finally {
		source?.close();
	}
}

function runQuickCheckInChild(
	databasePath: string,
	immutable: boolean | undefined,
): QuickCheckReply {
	try {
		return withChildSource(databasePath, immutable, (source) => {
			source.exec("PRAGMA query_only = ON");
			for (const row of source.query<{ quick_check: string }, []>("PRAGMA quick_check").iterate()) {
				if (row.quick_check !== "ok") {
					return { kind: "damaged", code: "integrity_result" };
				}
			}
			return { kind: "ok" };
		});
	} catch (error) {
		const code = sqliteErrorCode(error);
		return {
			kind:
				code.startsWith("SQLITE_CORRUPT") || code === "SQLITE_NOTADB" ? "damaged" : "unavailable",
			code,
		};
	}
}

function runMemoryHealthInChild(
	databasePath: string,
	immutable: boolean | undefined,
	stuckCutoff: number,
): MemoryHealthReply {
	try {
		return withChildSource(databasePath, immutable, (source) => {
			source.exec("PRAGMA query_only = ON");

			let integrity: "ok" | "corrupt" | "unknown" = "ok";
			for (const row of source.query<{ quick_check: string }, []>("PRAGMA quick_check").iterate()) {
				if (row.quick_check !== "ok") {
					integrity = "corrupt";
					break;
				}
			}
			if (integrity !== "ok") {
				return {
					integrity,
					hasMemory: false,
					ftsOk: false,
					stuckForgets: 0,
					conflicts: 0,
					pendingSalience: 0,
				};
			}

			const existingTables = new Set(
				source
					.query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'")
					.all()
					.map((row) => row.name),
			);
			const presentMemTables = REQUIRED_MEMORY_TABLES.filter((name) => existingTables.has(name));
			const hasMemory = presentMemTables.length > 0;
			if (!hasMemory) {
				return {
					integrity: "ok",
					hasMemory: false,
					ftsOk: true,
					stuckForgets: 0,
					conflicts: 0,
					pendingSalience: 0,
				};
			}

			const missingTables = REQUIRED_MEMORY_TABLES.filter((name) => !existingTables.has(name));
			if (missingTables.length > 0) {
				return {
					integrity: "unknown",
					hasMemory: true,
					ftsOk: false,
					stuckForgets: 0,
					conflicts: 0,
					pendingSalience: 0,
					missingTables,
				};
			}

			let ftsOk = true;
			let stuckForgets = 0;
			let conflicts = 0;
			let pendingSalience = 0;
			let queryError = false;

			try {
				const counts = source
					.query<{ active: number; fts: number; pages: number; pageFts: number }, []>(
						`SELECT
							(SELECT count(*) FROM mem_entry WHERE status = 'active') AS active,
							(SELECT count(*) FROM mem_fts) AS fts,
							(SELECT count(*) FROM mem_page) AS pages,
							(SELECT count(*) FROM mem_page_fts) AS pageFts`,
					)
					.get();
				source.query("SELECT 1 FROM mem_fts LIMIT 1").get();
				source.query("SELECT 1 FROM mem_page_fts LIMIT 1").get();
				if (!counts || counts.active !== counts.fts || counts.pages !== counts.pageFts) {
					ftsOk = false;
				}
			} catch {
				ftsOk = false;
				queryError = true;
			}

			try {
				const row = source
					.query<{ n: number }, [number]>(
						"SELECT count(*) AS n FROM mem_forget WHERE state = 'pending' AND at <= ?",
					)
					.get(stuckCutoff);
				stuckForgets = row?.n ?? 0;
			} catch {
				queryError = true;
			}

			try {
				const row = source
					.query<{ n: number }, []>(
						`SELECT
							(SELECT count(*) FROM mem_entry WHERE status = 'active' AND conflict_note IS NOT NULL AND conflict_note <> '') +
							(SELECT count(*) FROM mem_page WHERE conflict_note IS NOT NULL AND conflict_note <> '') AS n`,
					)
					.get();
				conflicts = row?.n ?? 0;
			} catch {
				queryError = true;
			}

			try {
				const row = source
					.query<{ n: number }, []>(
						"SELECT count(*) AS n FROM mem_salience WHERE state = 'pending'",
					)
					.get();
				pendingSalience = row?.n ?? 0;
			} catch {
				queryError = true;
			}

			return {
				integrity: queryError ? "unknown" : "ok",
				hasMemory: true,
				ftsOk,
				stuckForgets,
				conflicts,
				pendingSalience,
			};
		});
	} catch (error) {
		const code = sqliteErrorCode(error);
		return {
			integrity:
				code.startsWith("SQLITE_CORRUPT") || code === "SQLITE_NOTADB" ? "corrupt" : "unknown",
			hasMemory: false,
			ftsOk: false,
			stuckForgets: 0,
			conflicts: 0,
			pendingSalience: 0,
		};
	}
}

function runInspectSchemaInChild(
	databasePath: string,
	immutable: boolean | undefined,
	supportedVersion?: number,
	supportedCapabilities?: Readonly<Record<string, number>>,
): InspectSchemaReply {
	if (immutable === true) {
		const walStat = lstatSync(`${databasePath}-wal`, { throwIfNoEntry: false });
		if (walStat && walStat.size > 0) {
			return {
				ok: false,
				reason: "wal_not_checkpointed",
				message: `Cannot inspect live WAL database with immutable=1 while ${walStat.size} uncheckpointed WAL bytes exist`,
			};
		}
	}

	try {
		return withChildSource(databasePath, immutable, (source) => {
			source.exec("PRAGMA query_only = ON");

			const schema: VerifiedSchemaInfo = verifySchemaReadable(source, {
				supportedVersion: supportedVersion ?? SUPPORTED_THREAD_SCHEMA_VERSION,
				supportedCapabilities: supportedCapabilities ?? SUPPORTED_THREAD_CAPABILITIES,
			});

			const metaRow = source
				.query<
					{
						thread_id: string;
						writer_epoch: number;
						placement_epoch: number;
						placement_state: string;
						clean_close: number;
						open_count: number;
						active_conversation_id: number;
						next_commit_seq: number;
					},
					[]
				>(
					`SELECT thread_id, writer_epoch, placement_epoch, placement_state, clean_close, open_count, active_conversation_id, next_commit_seq
					FROM thread_meta WHERE singleton = 1`,
				)
				.get();

			const meta: InspectedThreadMetaSummary | undefined = metaRow
				? {
						threadId: metaRow.thread_id,
						writerEpoch: metaRow.writer_epoch,
						placementEpoch: metaRow.placement_epoch,
						placementState: metaRow.placement_state,
						cleanClose: metaRow.clean_close === 1,
						openCount: metaRow.open_count,
						activeConversationId: metaRow.active_conversation_id,
						nextCommitSeq: metaRow.next_commit_seq,
					}
				: undefined;

			return {
				ok: true,
				schema,
				...(meta !== undefined ? { meta } : {}),
			};
		});
	} catch (error) {
		if (error instanceof FutureSchemaVersionError) {
			return {
				ok: false,
				reason: "future_schema_version",
				message: error.message,
				component: error.component,
				minReaderVersion: error.minReaderVersion,
				supportedVersion: error.supportedVersion,
			};
		}
		if (error instanceof UnsupportedCapabilityError) {
			return {
				ok: false,
				reason: "unsupported_capability",
				message: error.message,
				capability: error.capability,
				minVersion: error.minVersion,
				...(error.supportedVersion !== undefined
					? { supportedVersion: error.supportedVersion }
					: {}),
			};
		}
		const code =
			error instanceof Error && "code" in error && typeof error.code === "string"
				? error.code
				: undefined;
		const reason =
			code === "unexpected_trigger" || code === "unexpected_view"
				? "unexpected_schema_object"
				: code === "missing_hudson_schema" ||
						code === "missing_thread_schema_component" ||
						code === "missing_required_table"
					? "missing_schema"
					: "error";
		return {
			ok: false,
			reason,
			message: error instanceof Error ? error.message : String(error),
		};
	}
}

async function runSnapshotInChild(
	databasePath: string,
	immutable: boolean | undefined,
	durable: boolean,
	readNextLine: () => Promise<string | undefined>,
): Promise<void> {
	// invariant(01-effect-v4-core-layers-protocol-store §Store): enforce umask 0077 before VACUUM INTO so the staged snapshot file is created directly with 0600 permissions and never exposed as 0644.
	const previousUmask = process.umask(0o077);
	let stagedPath = "";
	let succeeded = false;
	try {
		const initialImmutable = resolveInitialImmutable(immutable);
		let source: Database | undefined;
		try {
			const prepareSnapshotSource = (db: Database): bigint => {
				configureChildReaderPragmas(db);
				db.exec("PRAGMA synchronous = OFF");
				const syncVal = db.query("PRAGMA synchronous").values()[0]?.[0];
				if (syncVal !== 0) {
					throw new Error(`Snapshot reader requires synchronous=OFF, observed ${String(syncVal)}`);
				}
				const pageCountRow = db.query<{ page_count: number }, []>("PRAGMA page_count").get();
				const pageSizeRow = db.query<{ page_size: number }, []>("PRAGMA page_size").get();
				return BigInt(pageCountRow?.page_count ?? 0) * BigInt(pageSizeRow?.page_size ?? 4096);
			};

			let estimated: bigint;
			try {
				source = openSourceInChild(databasePath, initialImmutable);
				estimated = prepareSnapshotSource(source);
			} catch (error) {
				source?.close();
				source = undefined;
				if (!canFallbackToImmutable(databasePath, immutable, initialImmutable, error)) {
					throw error;
				}
				source = openSourceInChild(databasePath, true);
				estimated = prepareSnapshotSource(source);
			}
			process.stdout.write(`${JSON.stringify({ kind: "size", bytes: estimated.toString() })}\n`);

			const stageLine = await readNextLine();
			if (!stageLine) {
				throw new Error("Missing staging path frame from parent");
			}
			const parsed = JSON.parse(stageLine) as { stagedPath?: unknown };
			if (typeof parsed.stagedPath !== "string" || parsed.stagedPath.length === 0) {
				throw new Error("Invalid staging path frame from parent");
			}
			stagedPath = parsed.stagedPath;
			validateStagingTargetSync(stagedPath);
			source.query("VACUUM INTO ?").run(stagedPath);
			chmodSync(stagedPath, 0o600);
		} finally {
			source?.close();
		}

		const uri = pathToFileURL(stagedPath);
		uri.searchParams.set("immutable", "1");
		const copy = new Database(
			uri.href,
			sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
		);
		try {
			configureChildReaderPragmas(copy);
			for (const row of copy
				.query<{ integrity_check: string }, []>("PRAGMA integrity_check")
				.iterate()) {
				if (row.integrity_check !== "ok") {
					throw new Error(`Snapshot integrity check failed: ${row.integrity_check}`);
				}
			}
		} finally {
			copy.close();
		}

		const fd = openSync(stagedPath, "r");
		let bytes = 0;
		const hash = createHash("sha256");
		try {
			const buffer = Buffer.allocUnsafe(1024 * 1024);
			for (let count = readSync(fd, buffer); count > 0; count = readSync(fd, buffer)) {
				hash.update(buffer.subarray(0, count));
				bytes += count;
			}
			if (durable) {
				fsyncSync(fd);
			}
		} finally {
			closeSync(fd);
		}

		succeeded = true;
		process.stdout.write(
			`${JSON.stringify({ kind: "verified", bytes, sha256: hash.digest("hex") })}\n`,
		);
	} finally {
		process.umask(previousUmask);
		if (!succeeded && stagedPath) {
			cleanupStagedArtifactsSync(stagedPath);
		}
	}
}

export async function runSqliteReaderChildEntrypoint(): Promise<number> {
	const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
	const iterator = lines[Symbol.asyncIterator]();
	const readNextLine = async (): Promise<string | undefined> => {
		const next = await iterator.next();
		if (next.done) return undefined;
		const trimmed = next.value.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	};
	try {
		const first = await readNextLine();
		if (!first) {
			throw new Error("Missing SQLite reader request line");
		}
		const request = JSON.parse(first) as ChildWireRequest;
		switch (request.operation) {
			case "owner_log": {
				const { ownerLogPage } = await import("./owner-log-text.ts");
				const p = Schema.decodeUnknownSync(LogPlacement)(request.placement);
				const page = withChildSource(request.databasePath, undefined, (db) =>
					db.transaction(() => ownerLogPage(db, p))(),
				);
				process.stdout.write(`${JSON.stringify(page)}\n`);
				return 0;
			}
			case "scoped_history": {
				const scope = Schema.decodeUnknownSync(HistoryScope)(request.scope);
				const hits = withChildSource(request.databasePath, undefined, (db) =>
					db.transaction(() => scopedHistory(db, scope))(),
				);
				process.stdout.write(`${JSON.stringify(hits)}\n`);
				return 0;
			}
			case "scoped_history_batch": {
				const scopes = Schema.decodeUnknownSync(HistoryBatchScopes)(request.scopes);
				const hits = withChildSource(request.databasePath, undefined, (db) =>
					db.transaction(() => scopes.map((scope) => scopedHistory(db, scope)))(),
				);
				process.stdout.write(`${JSON.stringify(hits)}\n`);
				return 0;
			}
			case "quick_check": {
				const reply = runQuickCheckInChild(request.databasePath, request.immutable);
				process.stdout.write(`${JSON.stringify(reply)}\n`);
				return 0;
			}
			case "memory_health": {
				const reply = runMemoryHealthInChild(
					request.databasePath,
					request.immutable,
					request.stuckCutoff ?? 0,
				);
				process.stdout.write(`${JSON.stringify(reply)}\n`);
				return 0;
			}
			case "inspect_schema": {
				const reply = runInspectSchemaInChild(
					request.databasePath,
					request.immutable,
					request.supportedVersion,
					request.supportedCapabilities,
				);
				process.stdout.write(`${JSON.stringify(reply)}\n`);
				return 0;
			}
			case "snapshot": {
				await runSnapshotInChild(
					request.databasePath,
					request.immutable,
					request.durable !== false,
					readNextLine,
				);
				return 0;
			}
			default:
				throw new Error(
					`Unknown SQLite reader operation: ${String((request as { operation: unknown }).operation)}`,
				);
		}
	} finally {
		lines.close();
	}
}

export interface IsolatedReaderDriverOptions {
	readonly command?: readonly string[];
	readonly defaultTimeoutMs?: number;
}

function resolveDefaultReaderCommand(): readonly string[] {
	if (isCompiledBinaryUrl(import.meta.url)) {
		return [process.execPath, "sqlite-reader"];
	}
	return [process.execPath, fileURLToPath(import.meta.url), READER_CHILD_FLAG];
}

interface LineReader {
	readonly nextLine: () => Promise<string | undefined>;
	readonly close: () => void;
}

function createStreamLineReader(stream: ReadableStream<Uint8Array>): LineReader {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let ended = false;
	const queue: string[] = [];

	const pump = async (): Promise<void> => {
		while (queue.length === 0 && !ended) {
			const chunk = await reader.read();
			if (chunk.done) {
				ended = true;
				buffer += decoder.decode();
				if (buffer.length > 0) {
					queue.push(buffer);
					buffer = "";
				}
				return;
			}
			buffer += decoder.decode(chunk.value, { stream: true });
			for (;;) {
				const newline = buffer.indexOf("\n");
				if (newline === -1) break;
				const line = buffer.slice(0, newline).replace(/\r$/u, "");
				buffer = buffer.slice(newline + 1);
				if (line.length > 0) queue.push(line);
			}
		}
	};

	return {
		async nextLine(): Promise<string | undefined> {
			if (queue.length === 0 && !ended) {
				await pump();
			}
			return queue.shift();
		},
		close(): void {
			ended = true;
			void reader.cancel().catch(() => {});
		},
	};
}

function collectStderrTail(stream: ReadableStream<Uint8Array>, maxBytes = 4_096): Promise<string> {
	return (async () => {
		const reader = stream.getReader();
		const decoder = new TextDecoder();
		let text = "";
		try {
			for (;;) {
				const chunk = await reader.read();
				if (chunk.done) break;
				text += decoder.decode(chunk.value, { stream: true });
				if (text.length > maxBytes * 2) {
					text = text.slice(-maxBytes);
				}
			}
			text += decoder.decode();
		} catch {
			return text.slice(-maxBytes);
		} finally {
			reader.releaseLock();
		}
		return text.slice(-maxBytes).trim();
	})();
}

function abortSignalEffect(
	signal: AbortSignal,
	operation: string,
): Effect.Effect<never, IsolatedReaderError> {
	return Effect.callback<never, IsolatedReaderError>((resume) => {
		if (signal.aborted) {
			resume(
				Effect.fail(
					new IsolatedReaderError({
						operation,
						code: "aborted",
						message: `Isolated SQLite reader aborted during ${operation}`,
						cause: signal.reason,
					}),
				),
			);
			return;
		}
		const onAbort = () => {
			resume(
				Effect.fail(
					new IsolatedReaderError({
						operation,
						code: "aborted",
						message: `Isolated SQLite reader aborted during ${operation}`,
						cause: signal.reason,
					}),
				),
			);
		};
		signal.addEventListener("abort", onAbort, { once: true });
		return Effect.sync(() => {
			signal.removeEventListener("abort", onAbort);
		});
	});
}

function runInChildProcess<A>(
	operation: IsolatedReaderRequest["operation"],
	wireRequest: ChildWireRequest,
	command: readonly string[],
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	exchange: (ctx: {
		readonly readLine: () => Effect.Effect<string | undefined, IsolatedReaderError>;
		readonly writeLine: (line: string) => Effect.Effect<void, IsolatedReaderError>;
		readonly awaitExit: () => Effect.Effect<
			{ readonly exitCode: number; readonly stderr: string },
			IsolatedReaderError
		>;
	}) => Effect.Effect<A, IsolatedReaderError>,
): Effect.Effect<A, IsolatedReaderError> {
	return Effect.scoped(
		Effect.gen(function* () {
			if (signal?.aborted) {
				return yield* Effect.fail(
					new IsolatedReaderError({
						operation,
						code: "aborted",
						message: `Isolated SQLite reader aborted before spawning ${operation}`,
						cause: signal.reason,
					}),
				);
			}

			const clock = yield* Clock.Clock;

			// invariant(01-effect-v4-core-layers-protocol-store §Store): run reader strictly in a separate OS process and always kill + reap proc.exited in the acquireRelease finalizer so no parent PID fd ever touches thread.sqlite and no zombie child survives timeout or abort.
			const spawned = yield* Effect.acquireRelease(
				Effect.try({
					try: () => {
						const proc = Bun.spawn([...command], {
							stdin: "pipe",
							stdout: "pipe",
							stderr: "pipe",
							env: {
								LC_ALL: "C",
								TZ: "UTC",
								...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
							},
						});
						const stdoutReader = createStreamLineReader(proc.stdout);
						const stderrPromise = collectStderrTail(proc.stderr);
						return { proc, stdoutReader, stderrPromise };
					},
					catch: (error) =>
						new IsolatedReaderError({
							operation,
							code: "spawn_failed",
							message: `Failed to spawn isolated SQLite reader process for ${operation}`,
							cause: error,
						}),
				}),
				({ proc, stdoutReader }) =>
					Effect.promise(async () => {
						stdoutReader.close();
						try {
							proc.stdin.end();
						} catch {
							// invariant(01-effect-v4-core-layers-protocol-store §Store): ignore stdin close failure during child teardown.
						}
						if (proc.exitCode === null) {
							try {
								proc.kill("SIGKILL");
							} catch {
								// invariant(01-effect-v4-core-layers-protocol-store §Store): ignore ESRCH if child exited just before kill.
							}
						}
						await proc.exited;
					}),
			);

			const writeLine = (line: string): Effect.Effect<void, IsolatedReaderError> =>
				Effect.tryPromise({
					try: async () => {
						spawned.proc.stdin.write(`${line}\n`);
						await spawned.proc.stdin.flush();
					},
					catch: (error) =>
						new IsolatedReaderError({
							operation,
							code: "protocol",
							message: `Failed to write request frame to isolated reader (${operation})`,
							cause: error,
						}),
				});

			const readLine = (): Effect.Effect<string | undefined, IsolatedReaderError> =>
				Effect.tryPromise({
					try: () => spawned.stdoutReader.nextLine(),
					catch: (error) =>
						new IsolatedReaderError({
							operation,
							code: "protocol",
							message: `Failed to read response frame from isolated reader (${operation})`,
							cause: error,
						}),
				});

			const awaitExit = (): Effect.Effect<
				{ readonly exitCode: number; readonly stderr: string },
				IsolatedReaderError
			> =>
				Effect.tryPromise({
					try: async () => {
						try {
							spawned.proc.stdin.end();
						} catch {
							// invariant(01-effect-v4-core-layers-protocol-store §Store): stdin may already be closed.
						}
						const exitCode = await spawned.proc.exited;
						const stderr = await spawned.stderrPromise;
						return { exitCode, stderr };
					},
					catch: (error) =>
						new IsolatedReaderError({
							operation,
							code: "protocol",
							message: `Failed awaiting isolated reader exit (${operation})`,
							cause: error,
						}),
				});

			const work = Effect.gen(function* () {
				yield* writeLine(JSON.stringify(wireRequest));
				return yield* exchange({ readLine, writeLine, awaitExit });
			});

			let raced: Effect.Effect<A, IsolatedReaderError> = work;
			if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
				const timeoutEffect: Effect.Effect<never, IsolatedReaderError> = clock
					.sleep(Duration.millis(timeoutMs))
					.pipe(
						Effect.flatMap(() =>
							Effect.fail(
								new IsolatedReaderError({
									operation,
									code: "timeout",
									message: `Isolated SQLite reader timed out after ${timeoutMs} ms during ${operation}`,
								}),
							),
						),
					);
				raced = Effect.raceFirst(raced, timeoutEffect);
			}
			if (signal) {
				raced = Effect.raceFirst(raced, abortSignalEffect(signal, operation));
			}

			return yield* raced;
		}),
	);
}

export function makeIsolatedReaderService(
	driverOptions: IsolatedReaderDriverOptions = {},
): IsolatedReaderService {
	const command = driverOptions.command ?? resolveDefaultReaderCommand();
	const defaultTimeoutMs = driverOptions.defaultTimeoutMs;

	const quickCheck: IsolatedReaderService["quickCheck"] = (request) =>
		runInChildProcess(
			"quick_check",
			{
				operation: "quick_check",
				databasePath: request.databasePath,
				...(request.immutable !== undefined ? { immutable: request.immutable } : {}),
			},
			command,
			request.timeoutMs ?? defaultTimeoutMs,
			request.signal,
			({ readLine, awaitExit }) =>
				Effect.gen(function* () {
					const line = yield* readLine();
					const { exitCode, stderr } = yield* awaitExit();
					if (exitCode !== 0) {
						return yield* Effect.fail(
							new IsolatedReaderError({
								operation: "quick_check",
								code: "non_zero_exit",
								message: `Isolated quick_check exited with status ${exitCode}`,
								exitCode,
								...(stderr ? { stderr } : {}),
							}),
						);
					}
					if (!line) {
						return yield* Effect.fail(
							new IsolatedReaderError({
								operation: "quick_check",
								code: "protocol",
								message: "Isolated quick_check closed stdout without a result frame",
								...(stderr ? { stderr } : {}),
							}),
						);
					}
					return yield* Effect.try({
						try: () => decodeQuickCheckReply(JSON.parse(line)),
						catch: (error) =>
							new IsolatedReaderError({
								operation: "quick_check",
								code: "protocol",
								message: "Malformed JSON response from isolated quick_check",
								cause: error,
							}),
					});
				}),
		);

	const memoryHealth: IsolatedReaderService["memoryHealth"] = (request) =>
		runInChildProcess(
			"memory_health",
			{
				operation: "memory_health",
				databasePath: request.databasePath,
				...(request.immutable !== undefined ? { immutable: request.immutable } : {}),
				...(request.stuckCutoff !== undefined ? { stuckCutoff: request.stuckCutoff } : {}),
			},
			command,
			request.timeoutMs ?? defaultTimeoutMs,
			request.signal,
			({ readLine, awaitExit }) =>
				Effect.gen(function* () {
					const line = yield* readLine();
					const { exitCode, stderr } = yield* awaitExit();
					if (exitCode !== 0) {
						return yield* Effect.fail(
							new IsolatedReaderError({
								operation: "memory_health",
								code: "non_zero_exit",
								message: `Isolated memory_health exited with status ${exitCode}`,
								exitCode,
								...(stderr ? { stderr } : {}),
							}),
						);
					}
					if (!line) {
						return yield* Effect.fail(
							new IsolatedReaderError({
								operation: "memory_health",
								code: "protocol",
								message: "Isolated memory_health closed stdout without a result frame",
								...(stderr ? { stderr } : {}),
							}),
						);
					}
					return yield* Effect.try({
						try: () => decodeMemoryHealthReply(JSON.parse(line)),
						catch: (error) =>
							new IsolatedReaderError({
								operation: "memory_health",
								code: "protocol",
								message: "Malformed JSON response from isolated memory_health",
								cause: error,
							}),
					});
				}),
		);

	const inspectSchema: IsolatedReaderService["inspectSchema"] = (request) =>
		runInChildProcess(
			"inspect_schema",
			{
				operation: "inspect_schema",
				databasePath: request.databasePath,
				...(request.immutable !== undefined ? { immutable: request.immutable } : {}),
				...(request.supportedVersion !== undefined
					? { supportedVersion: request.supportedVersion }
					: {}),
				...(request.supportedCapabilities !== undefined
					? { supportedCapabilities: request.supportedCapabilities }
					: {}),
			},
			command,
			request.timeoutMs ?? defaultTimeoutMs,
			request.signal,
			({ readLine, awaitExit }) =>
				Effect.gen(function* () {
					const line = yield* readLine();
					const { exitCode, stderr } = yield* awaitExit();
					if (exitCode !== 0) {
						return yield* Effect.fail(
							new IsolatedReaderError({
								operation: "inspect_schema",
								code: "non_zero_exit",
								message: `Isolated inspect_schema exited with status ${exitCode}`,
								exitCode,
								...(stderr ? { stderr } : {}),
							}),
						);
					}
					if (!line) {
						return yield* Effect.fail(
							new IsolatedReaderError({
								operation: "inspect_schema",
								code: "protocol",
								message: "Isolated inspect_schema closed stdout without a result frame",
								...(stderr ? { stderr } : {}),
							}),
						);
					}
					return yield* Effect.try({
						try: () => decodeInspectSchemaReply(JSON.parse(line)),
						catch: (error) =>
							new IsolatedReaderError({
								operation: "inspect_schema",
								code: "protocol",
								message: "Malformed JSON response from isolated inspect_schema",
								cause: error,
							}),
					});
				}),
		);

	const snapshot: IsolatedReaderService["snapshot"] = (request) => {
		if (!request.stagedPath && !request.prepareStaging) {
			return Effect.fail(
				new IsolatedReaderError({
					operation: "snapshot",
					code: "protocol",
					message: "Snapshot request requires either stagedPath or prepareStaging",
				}),
			);
		}
		return Effect.suspend(() => {
			let activeStagedPath: string | undefined;

			return runInChildProcess(
				"snapshot",
				{
					operation: "snapshot",
					databasePath: request.databasePath,
					...(request.durable !== undefined ? { durable: request.durable } : {}),
					...(request.immutable !== undefined ? { immutable: request.immutable } : {}),
				},
				command,
				request.timeoutMs ?? defaultTimeoutMs,
				request.signal,
				({ readLine, writeLine, awaitExit }) =>
					Effect.gen(function* () {
						const sizeLine = yield* readLine();
						if (!sizeLine) {
							const { exitCode, stderr } = yield* awaitExit();
							return yield* Effect.fail(
								new IsolatedReaderError({
									operation: "snapshot",
									code: exitCode !== 0 ? "non_zero_exit" : "protocol",
									message: "Isolated snapshot reader closed before reporting size",
									exitCode,
									...(stderr ? { stderr } : {}),
								}),
							);
						}

						const sizeFrame = yield* Effect.try({
							try: () => decodeSizeFrame(JSON.parse(sizeLine)),
							catch: (error) =>
								new IsolatedReaderError({
									operation: "snapshot",
									code: "protocol",
									message: "Malformed size frame from isolated snapshot reader",
									cause: error,
								}),
						});
						const estimatedBytes = BigInt(sizeFrame.bytes);

						const resolvedStagedPath = request.prepareStaging
							? yield* request.prepareStaging(estimatedBytes)
							: (request.stagedPath as string);

						yield* Effect.try({
							try: () => {
								validateStagingTargetSync(resolvedStagedPath);
							},
							catch: (error) =>
								new IsolatedReaderError({
									operation: "snapshot",
									code: "protocol",
									message: `Invalid snapshot staging path: ${error instanceof Error ? error.message : String(error)}`,
									cause: error,
								}),
						});

						activeStagedPath = resolvedStagedPath;
						yield* writeLine(JSON.stringify({ stagedPath: resolvedStagedPath }));

						const verifiedLine = yield* readLine();
						const { exitCode, stderr } = yield* awaitExit();
						if (exitCode !== 0) {
							return yield* Effect.fail(
								new IsolatedReaderError({
									operation: "snapshot",
									code: "non_zero_exit",
									message: `Isolated snapshot reader exited with status ${exitCode}`,
									exitCode,
									...(stderr ? { stderr } : {}),
								}),
							);
						}
						if (!verifiedLine) {
							return yield* Effect.fail(
								new IsolatedReaderError({
									operation: "snapshot",
									code: "protocol",
									message: "Isolated snapshot reader exited without emitting verified digest frame",
									...(stderr ? { stderr } : {}),
								}),
							);
						}

						const verified = yield* Effect.try({
							try: () => decodeVerifiedFrame(JSON.parse(verifiedLine)),
							catch: (error) =>
								new IsolatedReaderError({
									operation: "snapshot",
									code: "protocol",
									message: "Malformed verified frame from isolated snapshot reader",
									cause: error,
								}),
						});

						// invariant(01-effect-v4-core-layers-protocol-store §Store): independently verify the staged snapshot file mode, size, and SHA-256 in the parent without trusting child stdout alone.
						yield* Effect.try({
							try: () => {
								hashFileAndVerifyPrivateSync(resolvedStagedPath, verified.bytes, verified.sha256);
							},
							catch: (error) =>
								error instanceof IsolatedReaderError
									? error
									: new IsolatedReaderError({
											operation: "snapshot",
											code: "digest_mismatch",
											message: `Staged snapshot verification failed: ${error instanceof Error ? error.message : String(error)}`,
											cause: error,
										}),
						});

						return {
							stagedPath: resolvedStagedPath,
							bytes: verified.bytes,
							sha256: verified.sha256,
							estimatedBytes,
						};
					}),
			).pipe(
				Effect.onExit((exit) =>
					Exit.isFailure(exit) && activeStagedPath !== undefined
						? Effect.sync(() => {
								cleanupStagedArtifactsSync(activeStagedPath as string);
							})
						: Effect.void,
				),
			);
		});
	};

	const run: IsolatedReaderService["run"] = (request) => {
		switch (request.operation) {
			case "owner_log":
			case "scoped_history":
				return runInChildProcess(
					request.operation,
					{
						operation: request.operation,
						databasePath: request.databasePath,
						...(request.operation === "owner_log"
							? { placement: request.placement }
							: { scope: request.scope }),
					},
					command,
					request.timeoutMs ?? defaultTimeoutMs,
					request.signal,
					({ readLine, awaitExit }) =>
						Effect.gen(function* () {
							const line = yield* readLine();
							const { exitCode } = yield* awaitExit();
							const owner = request.operation === "owner_log";
							const failed = new IsolatedReaderError({
								operation: request.operation,
								code: "protocol",
								message: owner ? "Invalid log page" : "Invalid history response",
							});
							if (exitCode !== 0 || !line || Buffer.byteLength(line) > (owner ? 100000 : 32768))
								return yield* failed;
							const result = yield* Effect.try({
								try: () => JSON.parse(line) as unknown,
								catch: () => failed,
							});
							return owner
								? {
										operation: "owner_log" as const,
										result: yield* Schema.decodeUnknownEffect(InspectorPage)(result).pipe(
											Effect.mapError(() => failed),
										),
									}
								: {
										operation: "scoped_history" as const,
										result: yield* Schema.decodeUnknownEffect(HistoryReply)(result).pipe(
											Effect.mapError(() => failed),
										),
									};
						}),
				);
			case "scoped_history_batch": {
				if (request.scopes.length === 0 || request.scopes.length > 32)
					return Effect.fail(
						new IsolatedReaderError({
							operation: "scoped_history_batch",
							code: "protocol",
							message: "Invalid history batch scopes",
						}),
					);
				const maxBytes = Math.min(524288, 32768 * request.scopes.length);
				return runInChildProcess(
					"scoped_history_batch",
					{
						operation: "scoped_history_batch",
						databasePath: request.databasePath,
						scopes: request.scopes,
					},
					command,
					request.timeoutMs ?? defaultTimeoutMs,
					request.signal,
					({ readLine, awaitExit }) =>
						Effect.gen(function* () {
							const line = yield* readLine();
							const { exitCode } = yield* awaitExit();
							const failed = new IsolatedReaderError({
								operation: "scoped_history_batch",
								code: "protocol",
								message: "Invalid history batch response",
							});
							if (exitCode !== 0 || !line || Buffer.byteLength(line) > maxBytes)
								return yield* failed;
							const result = yield* Effect.try({
								try: () => JSON.parse(line) as unknown,
								catch: () => failed,
							});
							return {
								operation: "scoped_history_batch" as const,
								result: yield* Schema.decodeUnknownEffect(HistoryBatchReply)(result).pipe(
									Effect.mapError(() => failed),
								),
							};
						}),
				);
			}
			case "quick_check":
				return quickCheck(request).pipe(
					Effect.map((result) => ({ operation: "quick_check" as const, result })),
				);
			case "snapshot":
				return snapshot(request).pipe(
					Effect.map((result) => ({ operation: "snapshot" as const, result })),
				);
			case "memory_health":
				return memoryHealth(request).pipe(
					Effect.map((result) => ({ operation: "memory_health" as const, result })),
				);
			case "inspect_schema":
				return inspectSchema(request).pipe(
					Effect.map((result) => ({ operation: "inspect_schema" as const, result })),
				);
		}
	};

	return {
		quickCheck,
		snapshot,
		memoryHealth,
		inspectSchema,
		run,
	};
}

export const IsolatedReaderLive: Layer.Layer<IsolatedReader> = Layer.succeed(
	IsolatedReader,
	makeIsolatedReaderService(),
);

if (import.meta.main && process.argv.includes(READER_CHILD_FLAG)) {
	runSqliteReaderChildEntrypoint()
		.then((code) => {
			process.exitCode = code;
		})
		.catch((error) => {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
		});
}

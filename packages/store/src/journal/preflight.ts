import { Database, constants as sqliteConstants } from "bun:sqlite";
import { lstatSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
	FenceSupersededError,
	FutureSchemaVersionError,
	IsolatedReaderError,
	LockHeldError,
	type PlacementState,
	PragmaMismatchError,
	PrivatePathError,
	type StorageFailure,
	StoreError,
	UnsupportedCapabilityError,
} from "../errors.ts";
import { verifySchemaReadable } from "../schema-v1.ts";
import { isDatabaseOpenInProcess } from "../sqlite.ts";
import type { OpenThreadJournalOptions, ThreadMetaRow } from "./types.ts";

export function wrapStorageFailure(
	error: unknown,
	fallbackMessage: string,
	code: string,
): StorageFailure {
	if (
		error instanceof StoreError ||
		error instanceof PragmaMismatchError ||
		error instanceof FenceSupersededError ||
		error instanceof LockHeldError ||
		error instanceof FutureSchemaVersionError ||
		error instanceof UnsupportedCapabilityError ||
		error instanceof PrivatePathError ||
		error instanceof IsolatedReaderError
	) {
		return error;
	}
	return new StoreError({
		code,
		message: `${fallbackMessage}: ${error instanceof Error ? error.message : String(error)}`,
		cause: error,
	});
}

type ExistingDbReadOnlyProbeResult =
	| { readonly kind: "ok"; readonly cleanClose: boolean }
	| { readonly kind: "empty" }
	| { readonly kind: "defer_to_open"; readonly cleanClose: boolean };

function hasNonEmptyWalSync(dbPath: string): boolean {
	const walStat = lstatSync(`${dbPath}-wal`, { throwIfNoEntry: false });
	return walStat !== undefined && walStat.size > 0;
}

export function hasNonEmptyHotJournalSync(dbPath: string): boolean {
	const journalStat = lstatSync(`${dbPath}-journal`, { throwIfNoEntry: false });
	return journalStat !== undefined && journalStat.size > 0;
}

function hasNonEmptySqliteSidecarSync(dbPath: string): boolean {
	return hasNonEmptyWalSync(dbPath) || hasNonEmptyHotJournalSync(dbPath);
}

function isSqliteCorruptOrDamagedError(error: unknown): boolean {
	if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") {
		return false;
	}
	return (
		error.code === "SQLITE_NOTADB" ||
		error.code.startsWith("SQLITE_CORRUPT") ||
		error.code.startsWith("SQLITE_IOERR")
	);
}

export function recoverHotJournalWithoutModeChangeSync(
	dbPath: string,
	options: OpenThreadJournalOptions,
	allowedPlacementStates: readonly PlacementState[],
): void {
	const stat = lstatSync(dbPath, { throwIfNoEntry: false });
	if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
		throw new PrivatePathError({
			code: stat?.isSymbolicLink() ? "symlink" : "not_regular_file",
			path: dbPath,
			message: "Refusing hot-journal recovery on non-private thread database file",
		});
	}
	if (stat.uid !== process.getuid?.()) {
		throw new PrivatePathError({
			code: "bad_owner",
			path: dbPath,
			message: "Refusing hot-journal recovery on thread database owned by another user",
		});
	}
	if ((stat.mode & 0o7777) !== 0o600) {
		throw new PrivatePathError({
			code: "bad_mode",
			path: dbPath,
			message: "Refusing hot-journal recovery on thread database with non-0600 permissions",
		});
	}
	if (isDatabaseOpenInProcess(dbPath)) {
		throw new StoreError({
			code: "database_already_open",
			message: `Database is already open in this process: ${dbPath}`,
		});
	}
	let db: Database | undefined;
	try {
		db = new Database(dbPath, { create: false, strict: true });
		db.exec("PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF; PRAGMA cell_size_check = ON");
		const hasAnyObject =
			db.query<{ name: string }, []>("SELECT name FROM main.sqlite_schema LIMIT 1").get() !== null;
		if (!hasAnyObject) {
			if (!options.init) {
				throw new StoreError({
					code: "uninitialized_thread_db",
					message: `Thread database at ${dbPath} is empty and no init metadata was provided`,
				});
			}
			assertInitPlacementFenceSync(options, allowedPlacementStates);
			return;
		}
		verifySchemaReadable(db, {
			...(options.supportedCapabilities !== undefined
				? { supportedCapabilities: options.supportedCapabilities }
				: {}),
		});
		const meta = db.query<ThreadMetaRow, []>("SELECT * FROM thread_meta WHERE singleton = 1").get();
		assertExistingThreadMetaFenceSync(dbPath, meta, options, allowedPlacementStates);
	} catch (error) {
		if (
			isSqliteCorruptOrDamagedError(error) ||
			(error instanceof StoreError &&
				error.code === "schema_verification_failed" &&
				isSqliteCorruptOrDamagedError(error.cause))
		) {
			return;
		}
		throw error;
	} finally {
		db?.close();
	}
}

export function assertInitPlacementFenceSync(
	options: OpenThreadJournalOptions,
	allowedPlacementStates: readonly PlacementState[],
): void {
	if (!options.init) return;
	const initPlacementEpoch = options.init.placementEpoch ?? 0;
	const initPlacementState = options.init.placementState ?? "active";
	const expectedPlacement = options.expectedPlacementEpoch ?? initPlacementEpoch;
	if (
		options.init.hostId !== options.runner.hostId ||
		initPlacementEpoch !== expectedPlacement ||
		!allowedPlacementStates.includes(initPlacementState)
	) {
		throw new FenceSupersededError({
			message: `Cannot open thread ${options.init.threadId} on host ${options.runner.hostId}: placement (${options.init.hostId}, ${initPlacementEpoch}, ${initPlacementState}) does not match expected (${options.runner.hostId}, ${expectedPlacement}, ${allowedPlacementStates.join("|")})`,
			expectedWriterEpoch: 0,
			actualWriterEpoch: 0,
			expectedPlacementEpoch: expectedPlacement,
			actualPlacementEpoch: initPlacementEpoch,
			placementState: initPlacementState,
		});
	}
}

function assertExistingThreadMetaFenceSync(
	dbPath: string,
	meta: ThreadMetaRow | null | undefined,
	options: OpenThreadJournalOptions,
	allowedPlacementStates: readonly PlacementState[],
): ThreadMetaRow {
	if (!meta) {
		throw new StoreError({
			code: "missing_thread_meta",
			message: `Thread database at ${dbPath} is missing thread_meta singleton`,
		});
	}
	if (options.init && meta.thread_id !== options.init.threadId) {
		throw new StoreError({
			code: "thread_id_mismatch",
			message: `Thread database thread_id "${meta.thread_id}" does not match requested "${options.init.threadId}"`,
		});
	}
	const expectedPlacement = options.expectedPlacementEpoch ?? meta.placement_epoch;
	if (
		meta.host_id !== options.runner.hostId ||
		meta.placement_epoch !== expectedPlacement ||
		!allowedPlacementStates.includes(meta.placement_state)
	) {
		throw new FenceSupersededError({
			message: `Cannot open thread ${meta.thread_id} on host ${options.runner.hostId}: placement (${meta.host_id}, ${meta.placement_epoch}, ${meta.placement_state}) does not match expected (${options.runner.hostId}, ${expectedPlacement}, ${allowedPlacementStates.join("|")})`,
			expectedWriterEpoch: meta.writer_epoch,
			actualWriterEpoch: meta.writer_epoch,
			expectedPlacementEpoch: expectedPlacement,
			actualPlacementEpoch: meta.placement_epoch,
			placementState: meta.placement_state,
		});
	}
	return meta;
}

function isReadOnlySqliteRecoverableError(error: unknown): boolean {
	if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") {
		return false;
	}
	return (
		error.code === "SQLITE_CANTOPEN" ||
		error.code === "SQLITE_READONLY" ||
		error.code.startsWith("SQLITE_READONLY_") ||
		error.code.startsWith("SQLITE_CORRUPT") ||
		error.code === "SQLITE_NOTADB" ||
		error.code.startsWith("SQLITE_IOERR")
	);
}

export function probeExistingThreadDbReadOnlySync(
	dbPath: string,
	options: OpenThreadJournalOptions,
	allowedPlacementStates: readonly PlacementState[],
): ExistingDbReadOnlyProbeResult {
	const stat = lstatSync(dbPath, { throwIfNoEntry: false });
	if (
		!stat ||
		stat.isSymbolicLink() ||
		!stat.isFile() ||
		stat.uid !== process.getuid?.() ||
		(stat.mode & 0o7777) !== 0o600
	) {
		return { kind: "defer_to_open", cleanClose: true };
	}
	if (isDatabaseOpenInProcess(dbPath)) {
		return { kind: "defer_to_open", cleanClose: true };
	}

	const hasSidecars = hasNonEmptySqliteSidecarSync(dbPath);
	let db: Database | undefined;
	try {
		if (!hasSidecars) {
			const uri = pathToFileURL(dbPath);
			uri.searchParams.set("immutable", "1");
			db = new Database(
				uri.href,
				sqliteConstants.SQLITE_OPEN_READONLY | sqliteConstants.SQLITE_OPEN_URI,
			);
		} else {
			db = new Database(dbPath, { readonly: true, strict: true });
		}
		db.exec("PRAGMA trusted_schema = OFF; PRAGMA cell_size_check = ON; PRAGMA query_only = ON");
		const hasAnyObject =
			db.query<{ name: string }, []>("SELECT name FROM main.sqlite_schema LIMIT 1").get() !== null;
		if (!hasAnyObject) {
			return { kind: "empty" };
		}

		verifySchemaReadable(db, {
			...(options.supportedCapabilities !== undefined
				? { supportedCapabilities: options.supportedCapabilities }
				: {}),
		});

		const meta = assertExistingThreadMetaFenceSync(
			dbPath,
			db.query<ThreadMetaRow, []>("SELECT * FROM thread_meta WHERE singleton = 1").get(),
			options,
			allowedPlacementStates,
		);
		return { kind: "ok", cleanClose: meta.clean_close === 1 };
	} catch (error) {
		if (
			error instanceof StoreError &&
			error.code === "schema_verification_failed" &&
			isReadOnlySqliteRecoverableError(error.cause)
		) {
			return { kind: "defer_to_open", cleanClose: false };
		}
		if (
			error instanceof FenceSupersededError ||
			error instanceof FutureSchemaVersionError ||
			error instanceof UnsupportedCapabilityError ||
			error instanceof StoreError
		) {
			throw error;
		}
		if (isReadOnlySqliteRecoverableError(error)) {
			return { kind: "defer_to_open", cleanClose: false };
		}
		throw error;
	} finally {
		db?.close();
	}
}

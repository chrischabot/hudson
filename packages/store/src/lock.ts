import { dlopen, FFIType, type Pointer, read } from "bun:ffi";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	ftruncateSync,
	lstatSync,
	readlinkSync,
	readSync,
	realpathSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import {
	LockHeldError,
	type LockOwner,
	LockOwnerSchema,
	PrivatePathError,
	StoreError,
} from "./errors.ts";
import { assertPrivateDirectorySync, openPrivateFileSync, readProcessIdentitySync } from "./fs.ts";

const LOCK_SH = 1;
const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;
const EINTR = 4;
const MAX_LOCK_OWNER_BYTES = 8_192;

const flockSignature = { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } as const;
const errnoSignature = { args: [], returns: FFIType.ptr } as const;

interface NativeFlock {
	readonly flock: (fd: number, operation: number) => number;
	readonly errno: () => Pointer | bigint | number | null;
	readonly wouldBlock: readonly number[];
}

function loadNativeFlock(): NativeFlock {
	if (process.platform === "darwin") {
		const { symbols } = dlopen("libSystem.B.dylib", {
			flock: flockSignature,
			__error: errnoSignature,
		});
		return {
			flock: symbols.flock,
			errno: symbols.__error,
			// external(darwin-errno): EAGAIN and EWOULDBLOCK are both 35 on Darwin.
			wouldBlock: [35],
		};
	}
	if (process.platform === "linux") {
		const { symbols } = dlopen("libc.so.6", {
			flock: flockSignature,
			__errno_location: errnoSignature,
		});
		return {
			flock: symbols.flock,
			errno: symbols.__errno_location,
			// external(linux-errno): EAGAIN and EWOULDBLOCK are 11 on Linux.
			wouldBlock: [11],
		};
	}
	throw new StoreError({
		code: "unsupported_platform",
		message: `Unsupported BSD flock platform: ${process.platform}`,
	});
}

let cachedNative: NativeFlock | undefined;

function getNativeFlock(): NativeFlock {
	cachedNative ??= loadNativeFlock();
	return cachedNative;
}

export type FileLockMode = "shared" | "exclusive";

export interface RunnerLockIdentity {
	readonly hostId: string;
	readonly runnerInstanceId: string;
	readonly runnerVersion: string;
}

export interface AcquiredFileLock {
	readonly lockPath: string;
	readonly mode: FileLockMode;
	readonly release: Effect.Effect<void>;
}

export interface AcquiredThreadLock {
	readonly lockPath: string;
	readonly owner: LockOwner;
	readonly release: Effect.Effect<void>;
}

export interface SyncFileLockHandle {
	readonly lockPath: string;
	readonly mode: FileLockMode;
	readonly release: () => void;
}

function readErrno(native: NativeFlock): number {
	const addr = native.errno();
	if (!addr) {
		throw new StoreError({
			code: "flock_errno_missing",
			message: "flock failed without a readable errno pointer",
		});
	}
	return read.i32(addr as Parameters<typeof read.i32>[0]);
}

const FORBIDDEN_SQLITE_LOCK_BASENAMES = new Set([
	"thread.sqlite",
	"thread.sqlite-wal",
	"thread.sqlite-shm",
	"thread.sqlite-journal",
]);
const SQLITE_MAGIC_HEADER = Buffer.from("SQLite format 3\0", "ascii");

function assertNotSqliteLockPath(lockPath: string): void {
	if (!lockPath) return;
	const name = basename(lockPath).toLowerCase();
	if (FORBIDDEN_SQLITE_LOCK_BASENAMES.has(name)) {
		throw new StoreError({
			code: "forbidden_sqlite_flock",
			message: `Refusing to acquire flock directly on ${name}; lock thread.lock instead`,
		});
	}
}

function assertDescriptorNotSqlite(fd: number, lockPath: string): void {
	assertNotSqliteLockPath(lockPath);
	if (process.platform === "linux") {
		try {
			const resolved = readlinkSync(`/proc/self/fd/${fd}`);
			assertNotSqliteLockPath(resolved);
		} catch (error) {
			if (error instanceof StoreError) throw error;
		}
	}
	const header = Buffer.alloc(16);
	let readCount = 0;
	try {
		readCount = readSync(fd, header, 0, 16, 0);
	} catch {
		readCount = 0;
	}
	if (readCount === 16 && header.equals(SQLITE_MAGIC_HEADER)) {
		throw new StoreError({
			code: "forbidden_sqlite_flock",
			message: `Refusing to acquire flock directly on SQLite database descriptor${lockPath ? ` (${lockPath})` : ""}`,
		});
	}
}

export function tryFlock(fd: number, mode: FileLockMode = "exclusive", lockPath = ""): boolean {
	assertDescriptorNotSqlite(fd, lockPath);
	const stat = fstatSync(fd);
	if (stat.nlink !== 1) {
		throw new PrivatePathError({
			path: lockPath,
			code: "nlink_mismatch",
			message: `Private lockfile must have exactly one hard link, found ${stat.nlink}`,
		});
	}
	const native = getNativeFlock();
	const op = (mode === "shared" ? LOCK_SH : LOCK_EX) | LOCK_NB;
	for (;;) {
		if (native.flock(fd, op) === 0) return true;
		const code = readErrno(native);
		if (code === EINTR) continue;
		if (native.wouldBlock.includes(code)) return false;
		throw new StoreError({
			code: "flock_failed",
			message: `flock failed on ${lockPath || "descriptor"} with errno ${code}`,
		});
	}
}

function unlockAndCloseSync(fd: number): void {
	try {
		const native = getNativeFlock();
		native.flock(fd, LOCK_UN | LOCK_NB);
	} catch {
		// invariant(01-effect-v4-core-layers-protocol-store R7): closeSync still releases BSD flock even if explicit unlock fails.
	}
	closeSync(fd);
}

const decodeLockOwner = Schema.decodeUnknownSync(LockOwnerSchema);

function readLockOwnerSync(fd: number): LockOwner | undefined {
	const buffer = Buffer.alloc(MAX_LOCK_OWNER_BYTES);
	const count = readSync(fd, buffer, 0, buffer.length, 0);
	if (count <= 0 || count >= buffer.length) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(buffer.toString("utf8", 0, count));
	} catch {
		return undefined;
	}
	try {
		return decodeLockOwner(parsed);
	} catch {
		return undefined;
	}
}

function writeLockOwnerSync(fd: number, owner: LockOwner, lockPath: string): void {
	const encoded = Buffer.from(JSON.stringify(owner), "utf8");
	if (encoded.byteLength >= MAX_LOCK_OWNER_BYTES) {
		throw new StoreError({
			code: "lock_owner_too_large",
			message: `Lock owner metadata (${encoded.byteLength} bytes) exceeds ${MAX_LOCK_OWNER_BYTES - 1} byte cap for ${lockPath}`,
		});
	}
	ftruncateSync(fd, 0);
	let offset = 0;
	while (offset < encoded.byteLength) {
		const written = writeSync(fd, encoded, offset, encoded.byteLength - offset, offset);
		if (written <= 0) {
			throw new StoreError({
				code: "lock_owner_write_failed",
				message: `Short write writing lock owner metadata to ${lockPath}`,
			});
		}
		offset += written;
	}
	fsyncSync(fd);
}

export function tryAcquireFileLockSync(
	lockPath: string,
	mode: FileLockMode = "exclusive",
): SyncFileLockHandle | undefined {
	assertNotSqliteLockPath(lockPath);
	const name = basename(lockPath);
	const parentIdentity = assertPrivateDirectorySync(dirname(lockPath));
	const canonicalLockPath = join(parentIdentity.canonicalPath, name);
	const fd = openPrivateFileSync(canonicalLockPath, constants.O_RDWR | constants.O_CREAT);
	try {
		if (!tryFlock(fd, mode, canonicalLockPath)) {
			closeSync(fd);
			return undefined;
		}
	} catch (error) {
		closeSync(fd);
		throw error;
	}
	let released = false;
	return {
		lockPath: canonicalLockPath,
		mode,
		release() {
			if (!released) {
				released = true;
				unlockAndCloseSync(fd);
			}
		},
	};
}

export function acquireServiceLeaseSync(
	databasePath: string,
	mode: FileLockMode,
): SyncFileLockHandle {
	const parentIdentity = assertPrivateDirectorySync(dirname(databasePath));
	const physicalDb = join(parentIdentity.canonicalPath, basename(databasePath));
	const leasePath = `${physicalDb}.maintenance.lock`;
	const lease = tryAcquireFileLockSync(leasePath, mode);
	if (!lease) {
		throw new LockHeldError({
			lockPath: leasePath,
			message: `Service database ${mode} lease is currently held: ${databasePath}`,
		});
	}
	try {
		const stat = lstatSync(physicalDb, { throwIfNoEntry: false });
		if (stat) {
			if (stat.isSymbolicLink()) {
				throw new PrivatePathError({
					path: physicalDb,
					code: "symlink",
					message: `Service database must not be a symlink: ${databasePath}`,
				});
			}
			if (!stat.isFile()) {
				throw new PrivatePathError({
					path: physicalDb,
					code: "not_regular_file",
					message: `Service database must be a regular file: ${databasePath}`,
				});
			}
			if (stat.nlink !== 1) {
				throw new PrivatePathError({
					path: physicalDb,
					code: "nlink_mismatch",
					message: `Service database must have one link, found ${stat.nlink}: ${databasePath}`,
				});
			}
			if (stat.uid !== process.getuid?.()) {
				throw new PrivatePathError({
					path: physicalDb,
					code: "bad_owner",
					message: `Service database owner mismatch at ${databasePath}`,
				});
			}
		}
		return lease;
	} catch (error) {
		lease.release();
		throw error;
	}
}

function lockAttempt<A>(
	lockPath: string,
	run: () => A,
): Effect.Effect<A, LockHeldError | PrivatePathError | StoreError> {
	return Effect.try({
		try: run,
		catch: (error) =>
			error instanceof LockHeldError ||
			error instanceof PrivatePathError ||
			error instanceof StoreError
				? error
				: new StoreError({
						code: "lock_error",
						message: `Lock operation failed on ${lockPath}: ${error instanceof Error ? error.message : String(error)}`,
						cause: error,
					}),
	});
}

export function acquireFileLock(
	lockPath: string,
	mode: FileLockMode = "exclusive",
): Effect.Effect<AcquiredFileLock, LockHeldError | PrivatePathError | StoreError, Scope.Scope> {
	return Effect.acquireRelease(
		lockAttempt(lockPath, () => {
			const handle = tryAcquireFileLockSync(lockPath, mode);
			if (!handle) {
				throw new LockHeldError({
					lockPath,
					message: `File lock (${mode}) is currently held: ${lockPath}`,
				});
			}
			return { lockPath: handle.lockPath, mode, release: Effect.sync(handle.release) };
		}),
		(lock) => lock.release,
	);
}

export function acquireThreadLock(
	directory: string,
	runner: RunnerLockIdentity,
): Effect.Effect<AcquiredThreadLock, LockHeldError | PrivatePathError | StoreError, Scope.Scope> {
	return Effect.gen(function* () {
		const clock = yield* Clock.Clock;
		// invariant(01-effect-v4-core-layers-protocol-store §Store): acquire BSD flock strictly on thread.lock and never on thread.sqlite so Linux POSIX lock release hazards cannot occur.
		const lockPath = yield* lockAttempt(directory, () =>
			join(assertPrivateDirectorySync(directory).canonicalPath, "thread.lock"),
		);
		const { fd, release } = yield* Effect.acquireRelease(
			lockAttempt(lockPath, () => {
				const fd = openPrivateFileSync(lockPath, constants.O_RDWR | constants.O_CREAT);
				let open = true;
				const release = Effect.sync(() => {
					if (open) {
						open = false;
						unlockAndCloseSync(fd);
					}
				});
				return { fd, release };
			}),
			(handle) => handle.release,
		);
		return yield* Effect.gen(function* () {
			if (!(yield* lockAttempt(lockPath, () => tryFlock(fd, "exclusive", lockPath)))) {
				let owner = readLockOwnerSync(fd);
				if (!owner) {
					yield* clock.sleep(Duration.millis(10));
					owner = readLockOwnerSync(fd);
				}
				return yield* new LockHeldError({
					lockPath,
					message: owner
						? `Thread locked by ${owner.runnerInstanceId} on ${owner.hostId} (pid ${owner.pid})`
						: `Thread locked at ${lockPath}; owner metadata is unreadable`,
					...(owner !== undefined ? { owner } : {}),
				});
			}
			return yield* lockAttempt(lockPath, () => {
				const proc = readProcessIdentitySync();
				const owner: LockOwner = {
					...proc,
					hostId: runner.hostId,
					runnerInstanceId: runner.runnerInstanceId,
					runnerVersion: runner.runnerVersion,
					acquiredMs: clock.currentTimeMillisUnsafe(),
				};
				writeLockOwnerSync(fd, owner, lockPath);
				return { lockPath: realpathSync(lockPath), owner, release };
			});
		}).pipe(Effect.onError(() => release));
	});
}

import { execFileSync } from "node:child_process";
import {
	closeSync,
	constants,
	fstatSync,
	fsyncSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join, parse, resolve, sep } from "node:path";
import { hexEncode, randomBytes, sha256 } from "@hudson/protocol/crypto";
import { PrivatePathError, type ProcessIdentity } from "./errors.ts";

function auditWin32PathDaclSync(path: string): void {
	const mod = require("./fs-win32.ts") as typeof import("./fs-win32.ts");
	mod.auditWin32DaclSync(path);
}

type FsConfinedModule = typeof import("./fs-confined.ts");

const loadConfined = (): FsConfinedModule => require("./fs-confined.ts") as FsConfinedModule;

export const checkForbiddenRepoSegment: FsConfinedModule["checkForbiddenRepoSegment"] = (...args) =>
	loadConfined().checkForbiddenRepoSegment(...args);

export const isWithinCanonicalRoot: FsConfinedModule["isWithinCanonicalRoot"] = (...args) =>
	loadConfined().isWithinCanonicalRoot(...args);

export const openWorkspaceFileNoFollowFd: FsConfinedModule["openWorkspaceFileNoFollowFd"] = (
	...args
) => loadConfined().openWorkspaceFileNoFollowFd(...args);

export const readConfinedRegularFileSync: FsConfinedModule["readConfinedRegularFileSync"] = (
	...args
) => loadConfined().readConfinedRegularFileSync(...args);

export const resolveConfinedWorkspacePathSync: FsConfinedModule["resolveConfinedWorkspacePathSync"] =
	(...args) => loadConfined().resolveConfinedWorkspacePathSync(...args);

export interface FileIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly size: bigint;
	readonly nlink: bigint;
	readonly canonicalParent: string;
	readonly canonicalPath: string;
}

export interface DirectoryIdentity {
	readonly dev: bigint;
	readonly ino: bigint;
	readonly canonicalPath: string;
}

type VersionedRecord = {
	schemaVersion: number;
	[field: string]: unknown;
};

const DARWIN_SYSTEM_SYMLINKS = new Set(["/tmp", "/var", "/etc"]);
const DIRECTORY_OPEN_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const textEncoder = new TextEncoder();

let cachedBootId: string | undefined;

function isErrno(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}

function currentUid(): number {
	const uid = process.getuid?.();
	if (uid === undefined) {
		throw new PrivatePathError({
			path: "/",
			code: "bad_owner",
			message: "Current POSIX uid is unavailable on this platform",
		});
	}
	return uid;
}

function toPrivateError(
	path: string,
	code: PrivatePathError["code"],
	message: string,
	cause?: unknown,
): PrivatePathError {
	if (cause instanceof PrivatePathError) return cause;
	return new PrivatePathError({
		path,
		code,
		message,
		...(cause !== undefined ? { cause } : {}),
	});
}

function checkOwnerAndMode(
	path: string,
	uid: number | bigint,
	mode: number | bigint,
	expectedMode: number,
): void {
	if (process.platform === "win32") {
		auditWin32PathDaclSync(path);
		return;
	}
	const expectedUid = currentUid();
	if (Number(uid) !== expectedUid) {
		throw new PrivatePathError({
			path,
			code: "bad_owner",
			message: `Unexpected owner uid ${String(uid)} on ${path}; expected ${expectedUid}`,
		});
	}
	const actualMode = Number(mode) & 0o7777;
	if (actualMode !== expectedMode) {
		throw new PrivatePathError({
			path,
			code: "bad_mode",
			message: `Unexpected mode 0${actualMode.toString(8)} on ${path}; expected 0${expectedMode.toString(8)}`,
		});
	}
}

export function isTrustedPathPermissionsSync(
	path: string,
	options?: { readonly allowRootOwner?: boolean },
): boolean {
	try {
		const linkStat = lstatSync(path);
		if (linkStat.isSymbolicLink()) return false;
		if (process.platform === "win32") {
			auditWin32PathDaclSync(path);
			return true;
		}
		if ((linkStat.mode & 0o002) !== 0) return false;
		const uid = process.getuid?.();
		if (uid !== undefined && linkStat.uid !== uid) {
			if (!(options?.allowRootOwner && linkStat.uid === 0)) return false;
		}
		return true;
	} catch {
		return false;
	}
}

export function assertNoSymlinkChainSync(targetPath: string, stopAt?: string): void {
	const absolute = resolve(targetPath);
	const boundary = stopAt !== undefined ? resolve(stopAt) : undefined;
	const rootDir = parse(absolute).root;
	let current = absolute;

	for (;;) {
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(current);
		} catch (error) {
			if (isErrno(error, "ENOENT")) {
				if (current === absolute) {
					const parent = dirname(current);
					if (parent === current) break;
					current = parent;
					continue;
				}
			}
			throw toPrivateError(current, "io", `Failed to inspect path component ${current}`, error);
		}

		if (stat.isSymbolicLink()) {
			// workaround(macos-system-symlinks): macOS aliases /tmp, /var, and /etc to /private/* at the root; allow only those exact OS root aliases when no tighter stopAt boundary is provided.
			const allowedDarwinRootAlias =
				boundary === undefined &&
				process.platform === "darwin" &&
				DARWIN_SYSTEM_SYMLINKS.has(current);
			if (!allowedDarwinRootAlias) {
				throw new PrivatePathError({
					path: current,
					code: "symlink",
					message: `Symbolic link rejected in private path chain: ${current}`,
				});
			}
		}

		if (current === rootDir || (boundary !== undefined && current === boundary)) {
			break;
		}
		const parent = dirname(current);
		if (parent === current) break;
		current = parent;
	}
}

export function assertPrivateDirectorySync(path: string, stopAt?: string): DirectoryIdentity {
	assertNoSymlinkChainSync(path, stopAt);
	let fd: number;
	try {
		fd = openSync(path, DIRECTORY_OPEN_FLAGS);
	} catch (error) {
		if (isErrno(error, "ELOOP")) {
			throw toPrivateError(path, "symlink", `Symbolic link rejected at directory ${path}`, error);
		}
		if (isErrno(error, "ENOTDIR")) {
			throw toPrivateError(path, "not_directory", `Expected a directory at ${path}`, error);
		}
		throw toPrivateError(path, "io", `Failed to open private directory ${path}`, error);
	}
	try {
		const stat = fstatSync(fd, { bigint: true });
		if (!stat.isDirectory()) {
			throw new PrivatePathError({
				path,
				code: "not_directory",
				message: `Expected a directory at ${path}`,
			});
		}
		checkOwnerAndMode(path, stat.uid, stat.mode, 0o700);
		const canonicalPath = realpathSync(path);
		const canonicalStat = lstatSync(canonicalPath, { bigint: true });
		if (canonicalStat.dev !== stat.dev || canonicalStat.ino !== stat.ino) {
			throw new PrivatePathError({
				path,
				code: "inode_changed",
				message: `Directory inode changed during verification at ${path}`,
			});
		}
		return {
			dev: stat.dev,
			ino: stat.ino,
			canonicalPath,
		};
	} finally {
		closeSync(fd);
	}
}

export function syncDirectorySync(path: string): void {
	let fd: number;
	try {
		fd = openSync(path, DIRECTORY_OPEN_FLAGS);
	} catch (error) {
		throw toPrivateError(path, "io", `Failed to open directory for sync: ${path}`, error);
	}
	try {
		fsyncSync(fd);
	} catch (error) {
		throw toPrivateError(path, "io", `Failed to fsync directory: ${path}`, error);
	} finally {
		closeSync(fd);
	}
}

function createSinglePrivateDirectory(path: string): void {
	let created = false;
	try {
		mkdirSync(path, { mode: 0o700 });
		created = true;
	} catch (error) {
		if (!isErrno(error, "EEXIST")) {
			throw toPrivateError(path, "io", `Failed to create private directory ${path}`, error);
		}
	}
	if (created) {
		// invariant(01-effect-v4-core-layers-protocol-store R7): fsync the canonical parent directory immediately after creating a private directory so the new entry is durable before use.
		syncDirectorySync(realpathSync(dirname(path)));
	}
}

export function ensurePrivateDirectorySync(
	path: string,
	options?: { readonly recursive?: boolean; readonly stopAt?: string },
): DirectoryIdentity {
	const absolute = resolve(path);
	if (options?.recursive) {
		const missing: string[] = [];
		let cursor = absolute;
		const rootDir = parse(absolute).root;
		while (cursor !== rootDir) {
			const existing = lstatSync(cursor, { throwIfNoEntry: false });
			if (existing) break;
			missing.push(cursor);
			const parent = dirname(cursor);
			if (parent === cursor) break;
			cursor = parent;
		}
		assertNoSymlinkChainSync(cursor, options.stopAt);
		for (let i = missing.length - 1; i >= 0; i--) {
			const dirPath = missing[i];
			if (dirPath !== undefined) {
				createSinglePrivateDirectory(dirPath);
			}
		}
	} else {
		assertNoSymlinkChainSync(dirname(absolute), options?.stopAt);
		createSinglePrivateDirectory(absolute);
	}
	return assertPrivateDirectorySync(absolute, options?.stopAt);
}

export function openPrivateFileSync(path: string, flags: number, stopAt?: string): number {
	if ((flags & constants.O_TRUNC) !== 0) {
		throw new PrivatePathError({
			path,
			code: "truncate_disallowed",
			message: `O_TRUNC is disallowed before validating descriptor for ${path}`,
		});
	}
	const parent = dirname(path);
	const parentIdentity = assertPrivateDirectorySync(parent, stopAt);
	const canonicalPath = join(parentIdentity.canonicalPath, basename(path));

	let fd: number;
	try {
		fd = openSync(canonicalPath, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
	} catch (error) {
		if (isErrno(error, "ELOOP")) {
			throw toPrivateError(path, "symlink", `Symbolic link rejected at file ${path}`, error);
		}
		throw toPrivateError(path, "io", `Failed to open private file ${path}`, error);
	}
	try {
		const stat = fstatSync(fd, { bigint: true });
		if (!stat.isFile()) {
			throw new PrivatePathError({
				path,
				code: "not_regular_file",
				message: `Expected a regular file at ${path}`,
			});
		}
		checkOwnerAndMode(path, stat.uid, stat.mode, 0o600);
		const pathStat = lstatSync(canonicalPath, { bigint: true });
		if (pathStat.dev !== stat.dev || pathStat.ino !== stat.ino) {
			throw new PrivatePathError({
				path,
				code: "inode_changed",
				message: `File inode changed during open at ${path}`,
			});
		}
		return fd;
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

export function readFileIdentitySync(path: string, stopAt?: string): FileIdentity | undefined {
	const parent = dirname(path);
	const parentIdentity = assertPrivateDirectorySync(parent, stopAt);
	const canonicalPath = join(parentIdentity.canonicalPath, basename(path));
	const stat = lstatSync(canonicalPath, { bigint: true, throwIfNoEntry: false });
	if (!stat) return undefined;
	if (stat.isSymbolicLink()) {
		throw new PrivatePathError({
			path,
			code: "symlink",
			message: `Symbolic link rejected at ${path}`,
		});
	}
	if (!stat.isFile()) {
		throw new PrivatePathError({
			path,
			code: "not_regular_file",
			message: `Expected a regular file at ${path}`,
		});
	}
	if (process.platform !== "win32" && Number(stat.uid) !== currentUid()) {
		throw new PrivatePathError({
			path,
			code: "bad_owner",
			message: `Unexpected owner uid ${String(stat.uid)} on ${path}`,
		});
	}
	if (process.platform === "win32") {
		auditWin32PathDaclSync(canonicalPath);
	}
	return {
		dev: stat.dev,
		ino: stat.ino,
		size: stat.size,
		nlink: stat.nlink,
		canonicalParent: parentIdentity.canonicalPath,
		canonicalPath,
	};
}

export function writeAllSync(fd: number, data: Uint8Array, path: string): void {
	let offset = 0;
	while (offset < data.byteLength) {
		const written = writeSync(fd, data, offset, data.byteLength - offset);
		if (written <= 0) {
			throw new PrivatePathError({
				path,
				code: "short_write",
				message: `Short write at offset ${offset} of ${data.byteLength} bytes for ${path}`,
			});
		}
		offset += written;
	}
}

function removeTemporarySync(tempPath: string): void {
	try {
		unlinkSync(tempPath);
	} catch (error) {
		if (!isErrno(error, "ENOENT")) {
			throw toPrivateError(tempPath, "io", `Failed to clean up temporary file ${tempPath}`, error);
		}
	}
}

export function atomicPublishSync(
	path: string,
	data: string | Uint8Array,
	stopAt?: string,
): FileIdentity {
	const parent = dirname(path);
	const parentIdentity = assertPrivateDirectorySync(parent, stopAt);
	const fileName = basename(path);
	if (fileName === "" || fileName === "." || fileName === ".." || fileName.includes(sep)) {
		throw new PrivatePathError({
			path,
			code: "io",
			message: `Invalid file name in atomic publish path: ${path}`,
		});
	}
	const canonicalTarget = join(parentIdentity.canonicalPath, fileName);

	const previous = lstatSync(canonicalTarget, { bigint: true, throwIfNoEntry: false });
	if (previous) {
		if (previous.isSymbolicLink()) {
			throw new PrivatePathError({
				path,
				code: "symlink",
				message: `Refusing to overwrite symbolic link at ${path}`,
			});
		}
		if (!previous.isFile()) {
			throw new PrivatePathError({
				path,
				code: "not_regular_file",
				message: `Refusing to overwrite non-regular file at ${path}`,
			});
		}
		checkOwnerAndMode(path, previous.uid, previous.mode, 0o600);
	}

	const suffix = hexEncode(randomBytes(12));
	const tempPath = join(parentIdentity.canonicalPath, `.${fileName}.${suffix}.tmp`);
	const bytes = typeof data === "string" ? textEncoder.encode(data) : data;
	let published = false;

	try {
		const fd = openPrivateFileSync(
			tempPath,
			constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
			stopAt,
		);
		let tempDev = 0n;
		let tempIno = 0n;
		try {
			writeAllSync(fd, bytes, tempPath);
			// invariant(01-effect-v4-core-layers-protocol-store R7): fsync file descriptor before rename so crash recovery never observes a zero-length or torn target file.
			fsyncSync(fd);
			const st = fstatSync(fd, { bigint: true });
			tempDev = st.dev;
			tempIno = st.ino;
		} finally {
			closeSync(fd);
		}
		renameSync(tempPath, canonicalTarget);
		published = true;
		// invariant(01-effect-v4-core-layers-protocol-store R7): fsync canonical parent directory after rename so the directory entry survives power loss.
		syncDirectorySync(parentIdentity.canonicalPath);
		const verified = lstatSync(canonicalTarget, { bigint: true });
		if (verified.dev !== tempDev || verified.ino !== tempIno) {
			throw new PrivatePathError({
				path,
				code: "inode_changed",
				message: `Published file inode changed immediately after rename at ${path}`,
			});
		}
		return {
			dev: verified.dev,
			ino: verified.ino,
			size: verified.size,
			nlink: verified.nlink,
			canonicalParent: parentIdentity.canonicalPath,
			canonicalPath: canonicalTarget,
		};
	} catch (error) {
		throw toPrivateError(path, "io", `Atomic publish failed for ${path}`, error);
	} finally {
		if (!published) {
			try {
				removeTemporarySync(tempPath);
			} catch {
				// invariant(01-effect-v4-core-layers-protocol-store R7): preserve the primary publish failure if temporary cleanup fails.
			}
		}
	}
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
	// invariant(01-effect-v4-core-layers-protocol-store R7): use Object.defineProperty so unknown keys including "__proto__" are preserved as own data properties without mutating prototypes.
	Object.defineProperty(target, key, {
		value,
		writable: true,
		enumerable: true,
		configurable: true,
	});
}

function cloneJsonObjectSafely(source: Record<string, unknown>): Record<string, unknown> {
	const copy: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(source)) {
		setOwnProperty(copy, key, value);
	}
	return copy;
}

function parseVersionedRecord(path: string, text: string): VersionedRecord {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw toPrivateError(path, "invalid_record", `Malformed JSON record at ${path}`, error);
	}
	if (
		!parsed ||
		typeof parsed !== "object" ||
		Array.isArray(parsed) ||
		!Object.hasOwn(parsed, "schemaVersion") ||
		typeof (parsed as Record<string, unknown>).schemaVersion !== "number" ||
		!Number.isSafeInteger((parsed as Record<string, unknown>).schemaVersion) ||
		((parsed as Record<string, unknown>).schemaVersion as number) < 1
	) {
		throw new PrivatePathError({
			path,
			code: "invalid_record",
			message: `Invalid versioned JSON record at ${path}`,
		});
	}
	return cloneJsonObjectSafely(parsed as Record<string, unknown>) as VersionedRecord;
}

export function readVersionedRecordSync(path: string, stopAt?: string): VersionedRecord {
	const fd = openPrivateFileSync(path, constants.O_RDONLY, stopAt);
	try {
		return parseVersionedRecord(path, readFileSync(fd, "utf8"));
	} finally {
		closeSync(fd);
	}
}

export function publishContentAddressedSync(
	blobDirectory: string,
	data: Uint8Array,
): { readonly sha256: string; readonly size: number; readonly path: string } {
	const dirIdentity = assertPrivateDirectorySync(blobDirectory);
	const digest = hexEncode(sha256(data));
	const bucket = join(dirIdentity.canonicalPath, digest.slice(0, 2));
	ensurePrivateDirectorySync(bucket, { stopAt: dirIdentity.canonicalPath });
	const finalPath = join(bucket, digest);
	const tempPath = join(bucket, `.${digest}.${hexEncode(randomBytes(8))}.tmp`);

	try {
		const fd = openPrivateFileSync(
			tempPath,
			constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
			dirIdentity.canonicalPath,
		);
		try {
			writeAllSync(fd, data, tempPath);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		try {
			linkSync(tempPath, finalPath);
		} catch (error) {
			if (!isErrno(error, "EEXIST")) {
				throw toPrivateError(finalPath, "io", `Failed to link blob ${finalPath}`, error);
			}
			const existingFd = openPrivateFileSync(
				finalPath,
				constants.O_RDONLY,
				dirIdentity.canonicalPath,
			);
			try {
				const st = fstatSync(existingFd);
				if (st.size !== data.byteLength) {
					throw new PrivatePathError({
						path: finalPath,
						code: "size_mismatch",
						message: `Existing blob size ${st.size} differs from expected ${data.byteLength} at ${finalPath}`,
					});
				}
				const existingBytes = readFileSync(existingFd);
				const existingDigest = hexEncode(sha256(existingBytes));
				if (existingDigest !== digest) {
					throw new PrivatePathError({
						path: finalPath,
						code: "digest_mismatch",
						message: `Existing blob SHA-256 ${existingDigest} differs from expected ${digest} at ${finalPath}`,
					});
				}
			} finally {
				closeSync(existingFd);
			}
		}
		// invariant(01-effect-v4-core-layers-protocol-store R7): fsync bucket directory on both new link and EEXIST reuse so directory entry durability is guaranteed before DB references are written.
		syncDirectorySync(bucket);
		return { sha256: digest, size: data.byteLength, path: finalPath };
	} finally {
		try {
			removeTemporarySync(tempPath);
		} catch {
			// invariant(01-effect-v4-core-layers-protocol-store R7): always attempt removal of staged link source without masking completion or primary error.
		}
	}
}

function readDarwinCommand(program: string, args: readonly string[]): string {
	return execFileSync(program, [...args], {
		env: { LC_ALL: "C", TZ: "UTC" },
		encoding: "utf8",
		timeout: 2000,
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

export function readProcessIdentitySync(pid: number = process.pid): ProcessIdentity {
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		throw new PrivatePathError({
			path: `/proc/${String(pid)}`,
			code: "process_identity",
			message: `Expected a positive integer pid, received ${String(pid)}`,
		});
	}
	try {
		let processStart: string;
		if (process.platform === "linux") {
			cachedBootId ??= readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
			const statText = readFileSync(`/proc/${pid}/stat`, "utf8");
			const closeParen = statText.lastIndexOf(")");
			const startField = statText
				.slice(closeParen + 1)
				.trim()
				.split(/\s+/u)[19];
			if (closeParen === -1 || !startField || !/^\d+$/u.test(startField)) {
				throw new Error(`Malformed /proc/${pid}/stat start time`);
			}
			processStart = startField;
		} else if (process.platform === "darwin") {
			cachedBootId ??= readDarwinCommand("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]);
			processStart = readDarwinCommand("/bin/ps", ["-o", "lstart=", "-p", String(pid)]);
		} else {
			throw new Error(`Unsupported process identity platform: ${process.platform}`);
		}
		if (!cachedBootId || !processStart) {
			throw new Error("Incomplete kernel process identity");
		}
		return { pid, bootId: cachedBootId, processStart };
	} catch (error) {
		throw toPrivateError(
			`/proc/${pid}`,
			"process_identity",
			`Failed to read kernel process identity for pid ${pid}`,
			error,
		);
	}
}

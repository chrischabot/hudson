import { statfsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { PrivatePathError, StoreError } from "./errors.ts";
import { assertPrivateDirectorySync, type FileIdentity, readFileIdentitySync } from "./fs.ts";

const DEFAULT_FREE_SPACE_MARGIN_BYTES = 64n * 1024n * 1024n;

interface PathDriftAnchor {
	readonly path: string;
	readonly canonicalParent: string;
	readonly parentDev: bigint;
	readonly parentIno: bigint;
	readonly fileIdentity: FileIdentity | undefined;
}

interface FreeSpaceCheckOptions {
	readonly marginBytes?: bigint;
}

export function requireFreeSpaceSync(
	directory: string,
	bytes: number | bigint,
	options: FreeSpaceCheckOptions = {},
): void {
	const requiredBytes = BigInt(bytes) + (options.marginBytes ?? DEFAULT_FREE_SPACE_MARGIN_BYTES);
	let availableBytes: bigint;
	try {
		const stats = statfsSync(directory, { bigint: true });
		availableBytes = stats.bavail * stats.bsize;
	} catch (error) {
		throw new StoreError({
			code: "statfs_failed",
			message: `Failed to inspect disk space for ${directory}`,
			cause: error,
		});
	}
	if (availableBytes < requiredBytes) {
		throw new StoreError({
			code: "ENOSPC",
			message: `Insufficient disk space in ${directory}: need ${String(requiredBytes)} bytes, available ${String(availableBytes)}`,
		});
	}
}

export function capturePathAnchorSync(targetPath: string): PathDriftAnchor {
	const path = resolve(targetPath);
	const parent = assertPrivateDirectorySync(dirname(path));
	return {
		path,
		canonicalParent: parent.canonicalPath,
		parentDev: parent.dev,
		parentIno: parent.ino,
		fileIdentity: readFileIdentitySync(join(parent.canonicalPath, basename(path))),
	};
}

export function verifyNoDriftSync(anchor: PathDriftAnchor): PathDriftAnchor {
	const current = capturePathAnchorSync(anchor.path);
	const was = anchor.fileIdentity;
	const now = current.fileIdentity;
	const drift =
		current.canonicalParent !== anchor.canonicalParent ||
		current.parentDev !== anchor.parentDev ||
		current.parentIno !== anchor.parentIno
			? "Canonical parent directory drifted"
			: was === undefined
				? now === undefined
					? undefined
					: "Unexpected file appeared at anchored absent path"
				: now === undefined
					? "Tracked file disappeared across drift check"
					: now.dev !== was.dev ||
							now.ino !== was.ino ||
							now.canonicalParent !== was.canonicalParent
						? "File inode drifted"
						: undefined;
	if (drift !== undefined) {
		throw new PrivatePathError({
			path: anchor.path,
			code: "inode_changed",
			message: `${drift}: ${anchor.path}`,
		});
	}
	return current;
}

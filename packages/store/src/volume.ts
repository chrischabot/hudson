import { statfsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { PrivatePathError, StoreError } from "./errors.ts";
import { assertPrivateDirectorySync, type FileIdentity, readFileIdentitySync } from "./fs.ts";

const DEFAULT_FREE_SPACE_MARGIN_BYTES = 64n * 1024n * 1024n;
const VOLUME_LOW_CAP_BYTES = 30n * 1024n * 1024n * 1024n;
const VOLUME_FLOOR_CAP_BYTES = 5n * 1024n * 1024n * 1024n;

type VolumeSpaceTier = "ok" | "low" | "floor";

interface ProportionalDiskThresholds {
	readonly totalBytes: bigint;
	readonly lowWaterBytes: bigint;
	readonly floorBytes: bigint;
}

interface VolumeSpaceStatus extends ProportionalDiskThresholds {
	readonly availableBytes: bigint;
	readonly tier: VolumeSpaceTier;
}

interface PathDriftAnchor {
	readonly path: string;
	readonly canonicalParent: string;
	readonly parentDev: bigint;
	readonly parentIno: bigint;
	readonly fileIdentity: FileIdentity | undefined;
}

interface FreeSpaceCheckOptions {
	readonly marginBytes?: bigint;
	readonly enforceProportionalFloor?: boolean;
}

export function computeProportionalDiskThresholds(totalBytes: bigint): ProportionalDiskThresholds {
	const safeTotal = totalBytes > 0n ? totalBytes : 0n;
	const tenth = safeTotal / 10n;
	const hundredth = safeTotal / 100n;
	return {
		totalBytes: safeTotal,
		lowWaterBytes: tenth < VOLUME_LOW_CAP_BYTES ? tenth : VOLUME_LOW_CAP_BYTES,
		floorBytes: hundredth < VOLUME_FLOOR_CAP_BYTES ? hundredth : VOLUME_FLOOR_CAP_BYTES,
	};
}

function classifyVolumeSpaceSync(directory: string): VolumeSpaceStatus {
	let stats: ReturnType<typeof statfsSync>;
	try {
		stats = statfsSync(directory, { bigint: true });
	} catch (error) {
		throw new StoreError({
			code: "statfs_failed",
			message: `Failed to inspect disk space for ${directory}`,
			cause: error,
		});
	}
	const totalBytes = stats.blocks * stats.bsize;
	const availableBytes = stats.bavail * stats.bsize;
	const thresholds = computeProportionalDiskThresholds(totalBytes);
	const tier: VolumeSpaceTier =
		availableBytes < thresholds.floorBytes
			? "floor"
			: availableBytes < thresholds.lowWaterBytes
				? "low"
				: "ok";
	return {
		...thresholds,
		availableBytes,
		tier,
	};
}

export function requireFreeSpaceSync(
	directory: string,
	bytes: number | bigint,
	options: FreeSpaceCheckOptions = {},
): void {
	const status = classifyVolumeSpaceSync(directory);
	const baseMargin = options.marginBytes ?? DEFAULT_FREE_SPACE_MARGIN_BYTES;
	const effectiveMargin =
		options.enforceProportionalFloor || options.marginBytes === undefined
			? baseMargin > status.floorBytes
				? baseMargin
				: status.floorBytes
			: baseMargin;
	const requiredBytes = BigInt(bytes) + effectiveMargin;
	if (status.availableBytes < requiredBytes) {
		throw new StoreError({
			code: "ENOSPC",
			message: `Insufficient disk space in ${directory}: need ${String(requiredBytes)} bytes, available ${String(status.availableBytes)}`,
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

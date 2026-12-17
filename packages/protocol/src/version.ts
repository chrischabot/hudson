import { isNonNegativeSafeInt, NonNegativeInt } from "./ids.ts";
import { stored } from "./schema.ts";

export const sspMajor = 1;
export const sspMinor = 2;
export const sspMinMinor = Math.max(0, sspMinor - 2);
export const rpVersion = "1.0";
export const bpVersion = "1.0";
export const hubSubprotocol = "hudson.hub.v1";
export const DEFAULT_TOMBSTONE_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

export const RecordVersion = stored({ epoch: NonNegativeInt, rev: NonNegativeInt });

export interface RecordVersion {
	readonly epoch: number;
	readonly rev: number;
}

function isValidVersion(version: RecordVersion): boolean {
	return isNonNegativeSafeInt(version.epoch) && isNonNegativeSafeInt(version.rev);
}

function compareVersion(a: RecordVersion, b: RecordVersion): -1 | 0 | 1 {
	if (!isValidVersion(a) || !isValidVersion(b)) {
		throw new RangeError("RecordVersion epoch and rev must be non-negative safe integers");
	}
	if (a.epoch !== b.epoch) return a.epoch < b.epoch ? -1 : 1;
	return a.rev === b.rev ? 0 : a.rev < b.rev ? -1 : 1;
}

export function isNewer(held: RecordVersion, incoming: RecordVersion): boolean {
	return compareVersion(held, incoming) < 0;
}

export function negotiateMinor(peer: {
	readonly protocol: number;
	readonly minMinor: number;
	readonly maxMinor: number;
}): number | undefined {
	const common = Math.min(peer.maxMinor, sspMinor);
	if (
		peer.protocol !== sspMajor ||
		!Number.isSafeInteger(peer.minMinor) ||
		!Number.isSafeInteger(peer.maxMinor) ||
		peer.minMinor < 0 ||
		common < Math.max(sspMinMinor, peer.minMinor)
	) {
		return undefined;
	}
	return common;
}

export interface ReleaseVersion {
	readonly core: readonly bigint[];
	readonly pre?: readonly string[];
}

const releaseVersionParts =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?(?:\+[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*)?$/u;

export function parseReleaseVersion(text: string): ReleaseVersion | undefined {
	const match = releaseVersionParts.exec(text);
	if (!match) return undefined;
	const pre = match[4]?.split(".");
	if (pre?.some((part) => /^0\d+$/u.test(part))) return undefined;
	return { core: match.slice(1, 4).map(BigInt), ...(pre !== undefined ? { pre } : {}) };
}

export function precedesReleaseVersion(a: ReleaseVersion, b: ReleaseVersion): boolean {
	for (const [index, part] of a.core.entries()) {
		const other = b.core[index];
		if (other !== undefined && part !== other) return part < other;
	}
	if (!a.pre) return false;
	if (!b.pre) return true;
	for (const [index, left] of a.pre.entries()) {
		const right = b.pre[index];
		if (right === undefined) return false;
		if (left === right) continue;
		const numericLeft = /^\d+$/u.test(left);
		const numericRight = /^\d+$/u.test(right);
		if (numericLeft !== numericRight) return numericLeft;
		return numericLeft ? BigInt(left) < BigInt(right) : left < right;
	}
	return a.pre.length < b.pre.length;
}

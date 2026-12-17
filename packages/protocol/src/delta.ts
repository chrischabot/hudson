import * as Data from "effect/Data";
import { utf8ByteLength, writeUtf8Into } from "./codec.ts";
import { isNonNegativeSafeInt } from "./ids.ts";
import {
	DEFAULT_DELTA_LIMITS,
	type DeltaLimits,
	InvalidLimitsError,
	validateDeltaLimits,
} from "./limits.ts";

export const DELTA_CODEC_VERSION = 1 as const;

type PathSegment = string | number;
type DeltaPath = ReadonlyArray<PathSegment>;
type DeltaPathId = number;

interface ReplaceRootOp {
	readonly op: "r";
	readonly value: unknown;
}

interface SetOp {
	readonly op: "s";
	readonly path: DeltaPathId;
	readonly value: unknown;
}

interface DeleteOp {
	readonly op: "d";
	readonly path: DeltaPathId;
}

interface AppendTextOp {
	readonly op: "a";
	readonly path: DeltaPathId;
	readonly text: string;
}

interface TrimPrefixOp {
	readonly op: "t";
	readonly path: DeltaPathId;
	readonly count: number;
}

interface SpliceOp {
	readonly op: "p";
	readonly path: DeltaPathId;
	readonly index: number;
	readonly deleteCount: number;
	readonly items: ReadonlyArray<unknown>;
}

interface ReorderOp {
	readonly op: "m";
	readonly path: DeltaPathId;
	readonly order: ReadonlyArray<number>;
}

type DeltaOp =
	| ReplaceRootOp
	| SetOp
	| DeleteOp
	| AppendTextOp
	| TrimPrefixOp
	| SpliceOp
	| ReorderOp;

interface DeltaRevMeta {
	readonly baseRev: number;
	readonly fromRev: number;
	readonly toRev: number;
}

export interface DeltaBatch {
	readonly v: typeof DELTA_CODEC_VERSION;
	readonly baseRev: number;
	readonly fromRev: number;
	readonly toRev: number;
	readonly pathTable: ReadonlyArray<DeltaPath>;
	readonly ops: ReadonlyArray<DeltaOp>;
}

type DeltaCodecErrorReason =
	| "invalid_limits"
	| "batch_limit_exceeded"
	| "invalid_utf8_json"
	| "invalid_batch"
	| "unsupported_version"
	| "invalid_revisions"
	| "ops_limit_exceeded"
	| "paths_limit_exceeded"
	| "invalid_op"
	| "invalid_value";

export class DeltaCodecError extends Data.TaggedError("DeltaCodecError")<{
	readonly reason: DeltaCodecErrorReason;
	readonly message: string;
	readonly limit?: number | undefined;
	readonly observed?: number | undefined;
}> {}

type DeltaPathErrorReason =
	| "reserved_segment"
	| "invalid_segment"
	| "depth_exceeded"
	| "path_id_out_of_range"
	| "empty_path_forbidden";

export class DeltaPathError extends Data.TaggedError("DeltaPathError")<{
	readonly reason: DeltaPathErrorReason;
	readonly message: string;
	readonly segment?: PathSegment | undefined;
	readonly pathId?: number | undefined;
}> {}

export class DeltaInvalidTrimBoundaryError extends Data.TaggedError(
	"DeltaInvalidTrimBoundaryError",
)<{
	readonly count: number;
	readonly length: number;
	readonly path: DeltaPath;
	readonly message: string;
}> {}

export class DeltaInvalidPermutationError extends Data.TaggedError("DeltaInvalidPermutationError")<{
	readonly expectedLength: number;
	readonly order: ReadonlyArray<number>;
	readonly message: string;
}> {}

class DeltaApplyError extends Data.TaggedError("DeltaApplyError")<{
	readonly op: DeltaOp["op"];
	readonly path: DeltaPath;
	readonly message: string;
}> {}

export type DeltaError =
	| DeltaCodecError
	| DeltaPathError
	| DeltaInvalidTrimBoundaryError
	| DeltaInvalidPermutationError
	| DeltaApplyError;

const RESERVED_SEGMENTS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const MAX_VALUE_DEPTH = 256;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function hasLoneSurrogate(value: string): boolean {
	const len = value.length;
	for (let i = 0; i < len; i++) {
		const code = value.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			if (i + 1 >= len) return true;
			const next = value.charCodeAt(i + 1);
			if (next < 0xdc00 || next > 0xdfff) return true;
			i++;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return true;
		}
	}
	return false;
}

function isInsideSurrogatePair(value: string, offset: number): boolean {
	if (offset <= 0 || offset >= value.length) return false;
	const prev = value.charCodeAt(offset - 1);
	const curr = value.charCodeAt(offset);
	return prev >= 0xd800 && prev <= 0xdbff && curr >= 0xdc00 && curr <= 0xdfff;
}

function assertNoToJsonDescriptor(value: object): void {
	for (let cur: object | null = value; cur !== null; cur = Object.getPrototypeOf(cur)) {
		if (Object.getOwnPropertyDescriptor(cur, "toJSON") !== undefined) {
			throw new DeltaCodecError({
				reason: "invalid_value",
				message: "object or prototype with toJSON descriptor is not a valid JSON delta value",
			});
		}
	}
}

function validateJsonValue(value: unknown, active: Set<object> = new Set(), depth = 0): void {
	if (value === null || typeof value === "boolean") return;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) {
			throw new DeltaCodecError({
				reason: "invalid_value",
				message: `non-finite number is not a valid JSON delta value: ${String(value)}`,
			});
		}
		return;
	}
	if (typeof value === "string") {
		if (hasLoneSurrogate(value)) {
			throw new DeltaCodecError({
				reason: "invalid_value",
				message: "string containing lone UTF-16 surrogate is not a valid JSON delta value",
			});
		}
		return;
	}
	if (typeof value !== "object") {
		throw new DeltaCodecError({
			reason: "invalid_value",
			message: `unsupported non-JSON delta value of type ${typeof value}`,
		});
	}
	if (depth >= MAX_VALUE_DEPTH) {
		throw new DeltaCodecError({
			reason: "invalid_value",
			message: `delta value nesting depth exceeds limit of ${String(MAX_VALUE_DEPTH)}`,
		});
	}
	if (active.has(value)) {
		throw new DeltaCodecError({
			reason: "invalid_value",
			message: "cyclic reference is not a valid JSON delta value",
		});
	}
	active.add(value);
	try {
		if (Array.isArray(value)) {
			assertNoToJsonDescriptor(value);
			const ownKeys = Reflect.ownKeys(value);
			if (ownKeys.length !== value.length + 1) {
				throw new DeltaCodecError({
					reason: "invalid_value",
					message: "array contains sparse holes, extra properties, or symbol keys",
				});
			}
			for (const key of ownKeys) {
				if (typeof key !== "string") {
					throw new DeltaCodecError({
						reason: "invalid_value",
						message: "symbol property key is not a valid JSON delta value",
					});
				}
				if (key === "length") continue;
				const index = Number(key);
				if (
					!Number.isSafeInteger(index) ||
					index < 0 ||
					index >= value.length ||
					String(index) !== key
				) {
					throw new DeltaCodecError({
						reason: "invalid_value",
						message: `extra array property is not a valid JSON delta value: ${key}`,
					});
				}
				const desc = Object.getOwnPropertyDescriptor(value, key);
				if (
					desc === undefined ||
					!desc.enumerable ||
					desc.get !== undefined ||
					desc.set !== undefined
				) {
					throw new DeltaCodecError({
						reason: "invalid_value",
						message: `array element ${key} must be an enumerable data property`,
					});
				}
				validateJsonValue(desc.value, active, depth + 1);
			}
			return;
		}
		if (!isPlainObject(value)) {
			throw new DeltaCodecError({
				reason: "invalid_value",
				message: "non-plain object is not a valid JSON delta value",
			});
		}
		assertNoToJsonDescriptor(value);
		for (const key of Reflect.ownKeys(value)) {
			if (typeof key !== "string") {
				throw new DeltaCodecError({
					reason: "invalid_value",
					message: "symbol property key is not a valid JSON delta value",
				});
			}
			const desc = Object.getOwnPropertyDescriptor(value, key);
			if (desc === undefined || !desc.enumerable) {
				throw new DeltaCodecError({
					reason: "invalid_value",
					message: `non-enumerable property is not a valid JSON delta value: ${key}`,
				});
			}
			if (desc.get !== undefined || desc.set !== undefined) {
				throw new DeltaCodecError({
					reason: "invalid_value",
					message: `accessor property is not a valid JSON delta value: ${key}`,
				});
			}
			if (hasLoneSurrogate(key)) {
				throw new DeltaCodecError({
					reason: "invalid_value",
					message: "object key containing lone UTF-16 surrogate is not a valid JSON delta value",
				});
			}
			validateJsonValue(desc.value, active, depth + 1);
		}
	} finally {
		active.delete(value);
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function checkedDeltaLimits(limits: DeltaLimits): DeltaLimits {
	try {
		return validateDeltaLimits(limits);
	} catch (error) {
		throw new DeltaCodecError({
			reason: "invalid_limits",
			message: error instanceof InvalidLimitsError ? error.message : "invalid delta limits",
		});
	}
}

function validatePath(path: unknown, maxDepth: number): DeltaPath {
	if (!Array.isArray(path)) {
		throw new DeltaPathError({
			reason: "invalid_segment",
			message: "delta path must be an array of string or non-negative integer segments",
		});
	}
	if (path.length > maxDepth) {
		throw new DeltaPathError({
			reason: "depth_exceeded",
			message: `delta path depth ${String(path.length)} exceeds limit ${String(maxDepth)}`,
		});
	}
	assertNoToJsonDescriptor(path);
	for (const segment of path) {
		if (typeof segment === "string") {
			if (RESERVED_SEGMENTS.has(segment)) {
				throw new DeltaPathError({
					reason: "reserved_segment",
					segment,
					message: `reserved path segment is forbidden: ${segment}`,
				});
			}
			if (hasLoneSurrogate(segment)) {
				throw new DeltaPathError({
					reason: "invalid_segment",
					segment,
					message: "path segment contains lone UTF-16 surrogate",
				});
			}
		} else if (!isNonNegativeSafeInt(segment)) {
			throw new DeltaPathError({
				reason: "invalid_segment",
				message: `invalid path segment: ${String(segment)}`,
			});
		}
	}
	return path as DeltaPath;
}

function validatePermutation(order: readonly number[], expectedLength: number): void {
	assertNoToJsonDescriptor(order);
	if (order.length !== expectedLength) {
		throw new DeltaInvalidPermutationError({
			expectedLength,
			order,
			message: `reorder permutation length ${String(order.length)} does not match array length ${String(expectedLength)}`,
		});
	}
	const seen = new Uint8Array(expectedLength);
	for (let i = 0; i < expectedLength; i++) {
		const src = order[i];
		if (src === undefined || !Number.isSafeInteger(src) || src < 0 || src >= expectedLength) {
			throw new DeltaInvalidPermutationError({
				expectedLength,
				order,
				message: `reorder permutation contains out-of-range index: ${String(src)}`,
			});
		}
		if (seen[src] === 1) {
			throw new DeltaInvalidPermutationError({
				expectedLength,
				order,
				message: `reorder permutation contains duplicate index: ${String(src)}`,
			});
		}
		seen[src] = 1;
	}
}

function validatePathId(pathId: unknown, pathCount: number): number {
	if (!isNonNegativeSafeInt(pathId) || pathId >= pathCount) {
		throw new DeltaPathError({
			reason: "path_id_out_of_range",
			...(typeof pathId === "number" ? { pathId } : {}),
			message: `delta path id ${String(pathId)} out of range for pathTable length ${String(pathCount)}`,
		});
	}
	return pathId;
}

function validateRevMeta(meta: DeltaRevMeta): void {
	if (
		!isNonNegativeSafeInt(meta.baseRev) ||
		!isNonNegativeSafeInt(meta.fromRev) ||
		!isNonNegativeSafeInt(meta.toRev) ||
		meta.baseRev > meta.fromRev ||
		meta.fromRev > meta.toRev
	) {
		throw new DeltaCodecError({
			reason: "invalid_revisions",
			message: `invalid revision range base=${String(meta.baseRev)} from=${String(meta.fromRev)} to=${String(meta.toRev)}`,
		});
	}
}

function validateDeltaBatch(
	batch: DeltaBatch,
	limits: DeltaLimits = DEFAULT_DELTA_LIMITS,
): DeltaBatch {
	const checked = checkedDeltaLimits(limits);
	if (batch.v !== DELTA_CODEC_VERSION) {
		throw new DeltaCodecError({
			reason: "unsupported_version",
			message: `unsupported delta batch version: ${String(batch.v)}`,
		});
	}
	validateRevMeta(batch);
	if (!Array.isArray(batch.pathTable)) {
		throw new DeltaCodecError({
			reason: "invalid_batch",
			message: "delta batch pathTable must be an array",
		});
	}
	if (batch.pathTable.length > checked.maxPaths) {
		throw new DeltaCodecError({
			reason: "paths_limit_exceeded",
			message: `delta pathTable length ${String(batch.pathTable.length)} exceeds limit ${String(checked.maxPaths)}`,
			limit: checked.maxPaths,
			observed: batch.pathTable.length,
		});
	}
	for (const path of batch.pathTable) {
		validatePath(path, checked.maxPathDepth);
	}
	if (!Array.isArray(batch.ops)) {
		throw new DeltaCodecError({
			reason: "invalid_batch",
			message: "delta batch ops must be an array",
		});
	}
	if (batch.ops.length > checked.maxOps) {
		throw new DeltaCodecError({
			reason: "ops_limit_exceeded",
			message: `delta ops length ${String(batch.ops.length)} exceeds limit ${String(checked.maxOps)}`,
			limit: checked.maxOps,
			observed: batch.ops.length,
		});
	}
	if (batch.ops.length > 0 && batch.toRev <= batch.fromRev) {
		throw new DeltaCodecError({
			reason: "invalid_revisions",
			message: `non-empty delta batch must strictly advance toRev > fromRev (from=${String(batch.fromRev)}, to=${String(batch.toRev)})`,
		});
	}
	const pathCount = batch.pathTable.length;
	for (const op of batch.ops) {
		switch (op.op) {
			case "r":
				validateJsonValue(op.value);
				break;
			case "s":
				validatePathId(op.path, pathCount);
				validateJsonValue(op.value);
				break;
			case "d": {
				const pathId = validatePathId(op.path, pathCount);
				const path = batch.pathTable[pathId];
				if (path === undefined || path.length === 0) {
					throw new DeltaPathError({
						reason: "empty_path_forbidden",
						pathId,
						message: "delete operation requires a non-empty path",
					});
				}
				break;
			}
			case "a":
				validatePathId(op.path, pathCount);
				if (typeof op.text !== "string") {
					throw new DeltaCodecError({
						reason: "invalid_op",
						message: "append text operation requires string text",
					});
				}
				if (hasLoneSurrogate(op.text)) {
					throw new DeltaCodecError({
						reason: "invalid_value",
						message: "append text contains lone UTF-16 surrogate",
					});
				}
				break;
			case "t":
				validatePathId(op.path, pathCount);
				if (!isNonNegativeSafeInt(op.count)) {
					throw new DeltaInvalidTrimBoundaryError({
						count: op.count,
						length: 0,
						path: batch.pathTable[op.path] ?? [],
						message: `trim prefix count must be a non-negative safe integer: ${String(op.count)}`,
					});
				}
				break;
			case "p":
				validatePathId(op.path, pathCount);
				if (
					!isNonNegativeSafeInt(op.index) ||
					!isNonNegativeSafeInt(op.deleteCount) ||
					!Array.isArray(op.items)
				) {
					throw new DeltaCodecError({
						reason: "invalid_op",
						message: "splice operation has invalid index, deleteCount, or items",
					});
				}
				validateJsonValue(op.items);
				break;
			case "m":
				validatePathId(op.path, pathCount);
				if (!Array.isArray(op.order)) {
					throw new DeltaCodecError({
						reason: "invalid_op",
						message: "reorder operation requires an index permutation array",
					});
				}
				validatePermutation(op.order, op.order.length);
				break;
			default:
				throw new DeltaCodecError({ reason: "invalid_op", message: "unknown delta operation tag" });
		}
	}
	return batch;
}

type EncodedDeltaOpTuple =
	| readonly ["r", unknown]
	| readonly ["s", number, unknown]
	| readonly ["d", number]
	| readonly ["a", number, string]
	| readonly ["t", number, number]
	| readonly ["p", number, number, number, ReadonlyArray<unknown>]
	| readonly ["m", number, ReadonlyArray<number>];

type EncodedDeltaBatchTuple = readonly [
	typeof DELTA_CODEC_VERSION,
	number,
	number,
	number,
	ReadonlyArray<DeltaPath>,
	ReadonlyArray<EncodedDeltaOpTuple>,
];

function encodeOpTuple(op: DeltaOp): EncodedDeltaOpTuple {
	switch (op.op) {
		case "r":
			return ["r", op.value];
		case "s":
			return ["s", op.path, op.value];
		case "d":
			return ["d", op.path];
		case "a":
			return ["a", op.path, op.text];
		case "t":
			return ["t", op.path, op.count];
		case "p":
			return ["p", op.path, op.index, op.deleteCount, Array.from(op.items)];
		case "m":
			return ["m", op.path, Array.from(op.order)];
	}
}

function decodeOpTuple(raw: unknown, pathTable: ReadonlyArray<DeltaPath>): DeltaOp {
	if (!Array.isArray(raw) || raw.length < 2) {
		throw new DeltaCodecError({
			reason: "invalid_op",
			message: "encoded delta op must be a tuple",
		});
	}
	const tag = raw[0];
	const pathCount = pathTable.length;
	switch (tag) {
		case "r":
			if (raw.length !== 2) {
				throw new DeltaCodecError({
					reason: "invalid_op",
					message: "replace-root tuple must have 2 elements",
				});
			}
			validateJsonValue(raw[1]);
			return { op: "r", value: raw[1] };
		case "s": {
			if (raw.length !== 3) {
				throw new DeltaCodecError({
					reason: "invalid_op",
					message: "set tuple must have 3 elements",
				});
			}
			const path = validatePathId(raw[1], pathCount);
			validateJsonValue(raw[2]);
			return { op: "s", path, value: raw[2] };
		}
		case "d": {
			if (raw.length !== 2) {
				throw new DeltaCodecError({
					reason: "invalid_op",
					message: "delete tuple must have 2 elements",
				});
			}
			const path = validatePathId(raw[1], pathCount);
			const targetPath = pathTable[path];
			if (targetPath === undefined || targetPath.length === 0) {
				throw new DeltaPathError({
					reason: "empty_path_forbidden",
					pathId: path,
					message: "delete operation requires a non-empty path",
				});
			}
			return { op: "d", path };
		}
		case "a": {
			if (raw.length !== 3 || typeof raw[2] !== "string") {
				throw new DeltaCodecError({
					reason: "invalid_op",
					message: "append-text tuple must be ['a', pathId, string]",
				});
			}
			if (hasLoneSurrogate(raw[2])) {
				throw new DeltaCodecError({
					reason: "invalid_value",
					message: "append text contains lone UTF-16 surrogate",
				});
			}
			const path = validatePathId(raw[1], pathCount);
			return { op: "a", path, text: raw[2] };
		}
		case "t": {
			if (raw.length !== 3) {
				throw new DeltaCodecError({
					reason: "invalid_op",
					message: "trim-prefix tuple must have 3 elements",
				});
			}
			const path = validatePathId(raw[1], pathCount);
			const count = raw[2];
			if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
				throw new DeltaInvalidTrimBoundaryError({
					count: typeof count === "number" ? count : Number.NaN,
					length: 0,
					path: pathTable[path] ?? [],
					message: `trim-prefix count must be a non-negative safe integer: ${String(count)}`,
				});
			}
			return { op: "t", path, count };
		}
		case "p": {
			if (
				raw.length !== 5 ||
				!isNonNegativeSafeInt(raw[2]) ||
				!isNonNegativeSafeInt(raw[3]) ||
				!Array.isArray(raw[4])
			) {
				throw new DeltaCodecError({
					reason: "invalid_op",
					message: "splice tuple must be ['p', pathId, index, deleteCount, items]",
				});
			}
			const path = validatePathId(raw[1], pathCount);
			const items = raw[4] as ReadonlyArray<unknown>;
			validateJsonValue(items);
			return { op: "p", path, index: raw[2], deleteCount: raw[3], items };
		}
		case "m": {
			if (raw.length !== 3 || !Array.isArray(raw[2])) {
				throw new DeltaCodecError({
					reason: "invalid_op",
					message: "reorder tuple must be ['m', pathId, order]",
				});
			}
			const path = validatePathId(raw[1], pathCount);
			const order = raw[2] as number[];
			validatePermutation(order, order.length);
			return { op: "m", path, order };
		}
		default:
			throw new DeltaCodecError({
				reason: "invalid_op",
				message: `unknown delta op code: ${String(tag)}`,
			});
	}
}

export function encodeDeltaBatch(
	batch: DeltaBatch,
	limits: DeltaLimits = DEFAULT_DELTA_LIMITS,
): Uint8Array<ArrayBuffer> {
	const checked = checkedDeltaLimits(limits);
	validateDeltaBatch(batch, checked);
	const encodedPaths: DeltaPath[] = new Array(batch.pathTable.length);
	for (let i = 0; i < batch.pathTable.length; i++) {
		const path = batch.pathTable[i];
		if (path !== undefined) encodedPaths[i] = Array.from(path);
	}
	const encodedOps: EncodedDeltaOpTuple[] = new Array(batch.ops.length);
	for (let i = 0; i < batch.ops.length; i++) {
		const op = batch.ops[i];
		if (op !== undefined) encodedOps[i] = encodeOpTuple(op);
	}
	const tuple: EncodedDeltaBatchTuple = [
		batch.v,
		batch.baseRev,
		batch.fromRev,
		batch.toRev,
		encodedPaths,
		encodedOps,
	];
	const jsonText = JSON.stringify(tuple);
	const byteLength = utf8ByteLength(jsonText);
	if (byteLength > checked.maxBatchBytes) {
		throw new DeltaCodecError({
			reason: "batch_limit_exceeded",
			message: `encoded delta batch ${String(byteLength)} bytes exceeds limit ${String(checked.maxBatchBytes)}`,
			limit: checked.maxBatchBytes,
			observed: byteLength,
		});
	}
	const bytes = new Uint8Array(byteLength);
	writeUtf8Into(jsonText, bytes, 0, byteLength);
	return bytes;
}

export function decodeDeltaBatch(
	bytes: Uint8Array,
	limits: DeltaLimits = DEFAULT_DELTA_LIMITS,
): DeltaBatch {
	const checked = checkedDeltaLimits(limits);
	if (bytes.byteLength > checked.maxBatchBytes) {
		throw new DeltaCodecError({
			reason: "batch_limit_exceeded",
			message: `encoded delta batch ${String(bytes.byteLength)} bytes exceeds limit ${String(checked.maxBatchBytes)}`,
			limit: checked.maxBatchBytes,
			observed: bytes.byteLength,
		});
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(utf8Decoder.decode(bytes));
	} catch {
		throw new DeltaCodecError({
			reason: "invalid_utf8_json",
			message: "delta batch is not valid UTF-8 JSON",
		});
	}
	if (!Array.isArray(parsed) || parsed.length !== 6) {
		throw new DeltaCodecError({
			reason: "invalid_batch",
			message: "delta batch wire payload must be a 6-element tuple",
		});
	}
	const [version, baseRev, fromRev, toRev, rawPaths, rawOps] = parsed;
	if (version !== DELTA_CODEC_VERSION) {
		throw new DeltaCodecError({
			reason: "unsupported_version",
			message: `unsupported delta batch version: ${String(version)}`,
		});
	}
	if (
		!isNonNegativeSafeInt(baseRev) ||
		!isNonNegativeSafeInt(fromRev) ||
		!isNonNegativeSafeInt(toRev) ||
		baseRev > fromRev ||
		fromRev > toRev
	) {
		throw new DeltaCodecError({
			reason: "invalid_revisions",
			message: `invalid revision range base=${String(baseRev)} from=${String(fromRev)} to=${String(toRev)}`,
		});
	}
	if (!Array.isArray(rawPaths)) {
		throw new DeltaCodecError({
			reason: "invalid_batch",
			message: "delta batch pathTable must be an array",
		});
	}
	if (rawPaths.length > checked.maxPaths) {
		throw new DeltaCodecError({
			reason: "paths_limit_exceeded",
			message: `delta pathTable length ${String(rawPaths.length)} exceeds limit ${String(checked.maxPaths)}`,
			limit: checked.maxPaths,
			observed: rawPaths.length,
		});
	}
	const pathTable: DeltaPath[] = new Array(rawPaths.length);
	for (let i = 0; i < rawPaths.length; i++) {
		pathTable[i] = validatePath(rawPaths[i], checked.maxPathDepth);
	}
	if (!Array.isArray(rawOps)) {
		throw new DeltaCodecError({
			reason: "invalid_batch",
			message: "delta batch ops must be an array",
		});
	}
	if (rawOps.length > checked.maxOps) {
		throw new DeltaCodecError({
			reason: "ops_limit_exceeded",
			message: `delta ops length ${String(rawOps.length)} exceeds limit ${String(checked.maxOps)}`,
			limit: checked.maxOps,
			observed: rawOps.length,
		});
	}
	if (rawOps.length > 0 && toRev <= fromRev) {
		throw new DeltaCodecError({
			reason: "invalid_revisions",
			message: `non-empty delta batch must strictly advance toRev > fromRev (from=${String(fromRev)}, to=${String(toRev)})`,
		});
	}
	const ops: DeltaOp[] = new Array(rawOps.length);
	for (let i = 0; i < rawOps.length; i++) {
		ops[i] = decodeOpTuple(rawOps[i], pathTable);
	}
	return { v: DELTA_CODEC_VERSION, baseRev, fromRev, toRev, pathTable, ops };
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (typeof a === "number" && typeof b === "number") {
		return Number.isNaN(a) && Number.isNaN(b);
	}
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
		return false;
	}
	const aIsArr = Array.isArray(a);
	const bIsArr = Array.isArray(b);
	if (aIsArr !== bIsArr) return false;
	if (aIsArr && bIsArr) {
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (!deepEqual(a[i], b[i])) return false;
		}
		return true;
	}
	if (!isPlainObject(a) || !isPlainObject(b)) return false;
	const keysA = Object.keys(a);
	const keysB = Object.keys(b);
	let definedA = 0;
	for (const key of keysA) {
		const valA = a[key];
		if (valA === undefined) continue;
		definedA++;
		if (!Object.hasOwn(b, key) || !deepEqual(valA, b[key])) return false;
	}
	let definedB = 0;
	for (const key of keysB) {
		if (b[key] !== undefined) definedB++;
	}
	return definedA === definedB;
}

function hasReservedOwnKey(record: Record<string, unknown>): boolean {
	for (const key of Object.keys(record)) {
		if (RESERVED_SEGMENTS.has(key)) return true;
	}
	return false;
}

function pathKey(path: DeltaPath): string {
	let key = "";
	for (let i = 0; i < path.length; i++) {
		const seg = path[i];
		if (typeof seg === "string") {
			key += `s${String(seg.length)}:${seg}|`;
		} else {
			key += `n:${String(seg)}|`;
		}
	}
	return key;
}

function findExactPermutation(
	prev: readonly unknown[],
	next: readonly unknown[],
): number[] | undefined {
	const len = prev.length;
	if (len !== next.length || len < 2) return undefined;
	const buckets = new Map<string, number[]>();
	for (let i = 0; i < len; i++) {
		let bucketKey: string;
		try {
			bucketKey = JSON.stringify(prev[i]) ?? "undefined";
		} catch {
			return undefined;
		}
		const list = buckets.get(bucketKey);
		if (list !== undefined) {
			list.push(i);
		} else {
			buckets.set(bucketKey, [i]);
		}
	}
	const order: number[] = new Array(len);
	let changed = false;
	for (let i = 0; i < len; i++) {
		let bucketKey: string;
		try {
			bucketKey = JSON.stringify(next[i]) ?? "undefined";
		} catch {
			return undefined;
		}
		const list = buckets.get(bucketKey);
		if (list === undefined || list.length === 0) return undefined;
		let matchedIndex = -1;
		for (let k = 0; k < list.length; k++) {
			const candidate = list[k];
			if (candidate !== undefined && deepEqual(prev[candidate], next[i])) {
				matchedIndex = candidate;
				list.splice(k, 1);
				break;
			}
		}
		if (matchedIndex === -1) return undefined;
		order[i] = matchedIndex;
		if (matchedIndex !== i) changed = true;
	}
	return changed ? order : undefined;
}

function objectsAlignForInPlaceDiff(a: unknown, b: unknown): boolean {
	if (!isPlainObject(a) || !isPlainObject(b)) return false;
	if (typeof a.id === "string" && typeof b.id === "string") return a.id === b.id;
	if (typeof a.id === "number" && typeof b.id === "number") return a.id === b.id;
	if (typeof a.key === "string" && typeof b.key === "string") return a.key === b.key;
	for (const key of Object.keys(a)) {
		if (Object.hasOwn(b, key)) return true;
	}
	return false;
}

class BatchLimitExceededSignal {
	readonly _tag = "BatchLimitExceededSignal";
}

export function diffRevisions(
	prev: unknown,
	next: unknown,
	revMeta: DeltaRevMeta,
	limits: DeltaLimits = DEFAULT_DELTA_LIMITS,
): DeltaBatch {
	const checked = checkedDeltaLimits(limits);
	validateRevMeta(revMeta);
	validateJsonValue(prev);
	validateJsonValue(next);

	if (deepEqual(prev, next)) {
		return {
			v: DELTA_CODEC_VERSION,
			baseRev: revMeta.baseRev,
			fromRev: revMeta.fromRev,
			toRev: revMeta.toRev,
			pathTable: [],
			ops: [],
		};
	}

	if (revMeta.toRev <= revMeta.fromRev) {
		throw new DeltaCodecError({
			reason: "invalid_revisions",
			message: `state-changing delta batch must strictly advance toRev > fromRev (from=${String(revMeta.fromRev)}, to=${String(revMeta.toRev)})`,
		});
	}

	// invariant(03-hudson-durable-engine-effect-v4-architecture.md §4.3): pathTable is strictly scoped to this single batch so late joiners and equivalence-class fan-out never drift
	const pathTable: DeltaPath[] = [];
	const pathIndex = new Map<string, number>();
	const ops: DeltaOp[] = [];

	const internPath = (path: DeltaPath): number => {
		const key = pathKey(path);
		const existing = pathIndex.get(key);
		if (existing !== undefined) return existing;
		if (pathTable.length >= checked.maxPaths) {
			throw new BatchLimitExceededSignal();
		}
		const id = pathTable.length;
		pathTable.push(path.slice());
		pathIndex.set(key, id);
		return id;
	};

	const pushOp = (op: DeltaOp): void => {
		if (ops.length >= checked.maxOps) {
			throw new BatchLimitExceededSignal();
		}
		ops.push(op);
	};

	const emitSetOrRoot = (path: DeltaPath, value: unknown): void => {
		if (path.length === 0) {
			pushOp({ op: "r", value });
		} else {
			pushOp({ op: "s", path: internPath(path), value });
		}
	};

	const diffStrings = (a: string, b: string, path: DeltaPath): void => {
		if (a === b) return;
		if (a.length > 0 && b.startsWith(a)) {
			pushOp({ op: "a", path: internPath(path), text: b.slice(a.length) });
			return;
		}
		if (b.length > 0 && b.length < a.length && a.endsWith(b)) {
			const trimCount = a.length - b.length;
			if (!isInsideSurrogatePair(a, trimCount)) {
				pushOp({ op: "t", path: internPath(path), count: trimCount });
				return;
			}
		}
		if (a.length >= 16 && b.length >= 16) {
			const anchor = b.slice(0, 16);
			let idx = a.indexOf(anchor, 1);
			while (idx > 0 && a.length - idx >= 16) {
				if (!isInsideSurrogatePair(a, idx)) {
					const retained = a.slice(idx);
					if (b.startsWith(retained)) {
						const pathId = internPath(path);
						pushOp({ op: "t", path: pathId, count: idx });
						const suffix = b.slice(retained.length);
						if (suffix.length > 0) {
							pushOp({ op: "a", path: pathId, text: suffix });
						}
						return;
					}
				}
				idx = a.indexOf(anchor, idx + 1);
			}
		}
		emitSetOrRoot(path, b);
	};

	const diffArrays = (a: readonly unknown[], b: readonly unknown[], path: DeltaPath): void => {
		if (a.length === 0 && b.length > 0) {
			pushOp({ op: "p", path: internPath(path), index: 0, deleteCount: 0, items: b.slice() });
			return;
		}
		if (b.length === 0 && a.length > 0) {
			pushOp({ op: "p", path: internPath(path), index: 0, deleteCount: a.length, items: [] });
			return;
		}
		if (a.length === b.length) {
			const permutation = findExactPermutation(a, b);
			if (permutation !== undefined) {
				pushOp({ op: "m", path: internPath(path), order: permutation });
				return;
			}
		}
		let prefix = 0;
		const minLen = Math.min(a.length, b.length);
		while (prefix < minLen && deepEqual(a[prefix], b[prefix])) {
			prefix++;
		}
		let suffix = 0;
		while (
			suffix < a.length - prefix &&
			suffix < b.length - prefix &&
			deepEqual(a[a.length - 1 - suffix], b[b.length - 1 - suffix])
		) {
			suffix++;
		}
		const prevMidLen = a.length - prefix - suffix;
		const nextMidLen = b.length - prefix - suffix;
		if (prevMidLen === 0 && nextMidLen === 0) return;

		if (prevMidLen === nextMidLen) {
			if (path.length >= checked.maxPathDepth) {
				emitSetOrRoot(path, b);
				return;
			}
			for (let i = 0; i < prevMidLen; i++) {
				const idx = prefix + i;
				if (!deepEqual(a[idx], b[idx])) {
					diffNode(a[idx], b[idx], [...path, idx]);
				}
			}
			return;
		}

		if (
			suffix === 0 &&
			prevMidLen > 0 &&
			nextMidLen > prevMidLen &&
			path.length < checked.maxPathDepth &&
			prevMidLen <= 4
		) {
			let allAligned = true;
			for (let i = 0; i < prevMidLen; i++) {
				if (!objectsAlignForInPlaceDiff(a[prefix + i], b[prefix + i])) {
					allAligned = false;
					break;
				}
			}
			if (allAligned) {
				for (let i = 0; i < prevMidLen; i++) {
					const idx = prefix + i;
					diffNode(a[idx], b[idx], [...path, idx]);
				}
				pushOp({
					op: "p",
					path: internPath(path),
					index: prefix + prevMidLen,
					deleteCount: 0,
					items: b.slice(prefix + prevMidLen),
				});
				return;
			}
		}

		pushOp({
			op: "p",
			path: internPath(path),
			index: prefix,
			deleteCount: prevMidLen,
			items: b.slice(prefix, prefix + nextMidLen),
		});
	};

	const diffObjects = (
		a: Record<string, unknown>,
		b: Record<string, unknown>,
		path: DeltaPath,
	): void => {
		if (path.length >= checked.maxPathDepth || hasReservedOwnKey(a) || hasReservedOwnKey(b)) {
			emitSetOrRoot(path, b);
			return;
		}
		for (const key of Object.keys(a)) {
			if (a[key] === undefined) continue;
			if (!Object.hasOwn(b, key) || b[key] === undefined) {
				pushOp({ op: "d", path: internPath([...path, key]) });
			}
		}
		for (const key of Object.keys(b)) {
			const nextVal = b[key];
			if (nextVal === undefined) continue;
			if (!Object.hasOwn(a, key) || a[key] === undefined) {
				pushOp({ op: "s", path: internPath([...path, key]), value: nextVal });
			} else if (!deepEqual(a[key], nextVal)) {
				diffNode(a[key], nextVal, [...path, key]);
			}
		}
	};

	const diffNode = (a: unknown, b: unknown, path: DeltaPath): void => {
		if (deepEqual(a, b)) return;
		if (typeof a === "string" && typeof b === "string") {
			diffStrings(a, b, path);
			return;
		}
		if (Array.isArray(a) && Array.isArray(b)) {
			diffArrays(a, b, path);
			return;
		}
		if (isPlainObject(a) && isPlainObject(b)) {
			diffObjects(a, b, path);
			return;
		}
		emitSetOrRoot(path, b);
	};

	try {
		diffNode(prev, next, []);
		return {
			v: DELTA_CODEC_VERSION,
			baseRev: revMeta.baseRev,
			fromRev: revMeta.fromRev,
			toRev: revMeta.toRev,
			pathTable,
			ops,
		};
	} catch (error) {
		if (error instanceof BatchLimitExceededSignal) {
			return {
				v: DELTA_CODEC_VERSION,
				baseRev: revMeta.baseRev,
				fromRev: revMeta.fromRev,
				toRev: revMeta.toRev,
				pathTable: [],
				ops: [{ op: "r", value: next }],
			};
		}
		throw error;
	}
}

function setOwnProperty(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, {
		value,
		writable: true,
		enumerable: true,
		configurable: true,
	});
}

function clonePlainObject(source: Record<string, unknown>): Record<string, unknown> {
	const clone: Record<string, unknown> =
		Object.getPrototypeOf(source) === null ? (Object.create(null) as Record<string, unknown>) : {};
	for (const key of Object.keys(source)) {
		setOwnProperty(clone, key, source[key]);
	}
	return clone;
}

function updateAtPath(
	root: unknown,
	path: DeltaPath,
	opTag: DeltaOp["op"],
	depth: number,
	updater: (current: unknown) => unknown,
): unknown {
	if (depth === path.length) {
		return updater(root);
	}
	const segment = path[depth];
	if (segment === undefined) {
		throw new DeltaApplyError({
			op: opTag,
			path,
			message: "missing path segment during traversal",
		});
	}
	if (Array.isArray(root)) {
		if (typeof segment !== "number" || !Number.isSafeInteger(segment)) {
			throw new DeltaApplyError({
				op: opTag,
				path,
				message: `cannot index array with non-integer segment: ${String(segment)}`,
			});
		}
		if (segment < 0 || segment >= root.length) {
			throw new DeltaApplyError({
				op: opTag,
				path,
				message: `array index ${String(segment)} out of bounds for length ${String(root.length)}`,
			});
		}
		const prevChild = root[segment];
		const nextChild = updateAtPath(prevChild, path, opTag, depth + 1, updater);
		if (Object.is(prevChild, nextChild)) return root;
		const nextArr = root.slice();
		nextArr[segment] = nextChild;
		return nextArr;
	}
	if (isPlainObject(root)) {
		if (typeof segment !== "string") {
			throw new DeltaApplyError({
				op: opTag,
				path,
				message: `cannot access object property with numeric segment: ${String(segment)}`,
			});
		}
		if (RESERVED_SEGMENTS.has(segment)) {
			throw new DeltaPathError({
				reason: "reserved_segment",
				segment,
				message: `reserved path segment is forbidden: ${segment}`,
			});
		}
		if (!Object.hasOwn(root, segment)) {
			throw new DeltaApplyError({
				op: opTag,
				path,
				message: `missing object property along path: ${segment}`,
			});
		}
		const prevChild = root[segment];
		const nextChild = updateAtPath(prevChild, path, opTag, depth + 1, updater);
		if (Object.is(prevChild, nextChild)) return root;
		const nextObj = clonePlainObject(root);
		setOwnProperty(nextObj, segment, nextChild);
		return nextObj;
	}
	throw new DeltaApplyError({
		op: opTag,
		path,
		message: `cannot traverse non-container at segment ${String(segment)}`,
	});
}

function setAtPath(root: unknown, path: DeltaPath, value: unknown): unknown {
	if (path.length === 0) return value;
	const parentPath = path.slice(0, -1);
	const leaf = path[path.length - 1];
	if (leaf === undefined) return value;
	return updateAtPath(root, parentPath, "s", 0, (parent) => {
		if (Array.isArray(parent)) {
			if (typeof leaf !== "number" || !Number.isSafeInteger(leaf)) {
				throw new DeltaApplyError({
					op: "s",
					path,
					message: `cannot set non-integer index on array: ${String(leaf)}`,
				});
			}
			if (leaf < 0 || leaf > parent.length) {
				throw new DeltaApplyError({
					op: "s",
					path,
					message: `array set index ${String(leaf)} out of bounds for length ${String(parent.length)}`,
				});
			}
			if (leaf < parent.length && Object.is(parent[leaf], value)) return parent;
			const nextArr = parent.slice();
			nextArr[leaf] = value;
			return nextArr;
		}
		if (isPlainObject(parent)) {
			if (typeof leaf !== "string") {
				throw new DeltaApplyError({
					op: "s",
					path,
					message: `cannot set numeric property on object: ${String(leaf)}`,
				});
			}
			if (RESERVED_SEGMENTS.has(leaf)) {
				throw new DeltaPathError({
					reason: "reserved_segment",
					segment: leaf,
					message: `reserved path segment is forbidden: ${leaf}`,
				});
			}
			if (Object.hasOwn(parent, leaf) && Object.is(parent[leaf], value)) return parent;
			const nextObj = clonePlainObject(parent);
			setOwnProperty(nextObj, leaf, value);
			return nextObj;
		}
		throw new DeltaApplyError({
			op: "s",
			path,
			message: "set parent target is not an object or array",
		});
	});
}

function deleteAtPath(root: unknown, path: DeltaPath): unknown {
	if (path.length === 0) {
		throw new DeltaPathError({
			reason: "empty_path_forbidden",
			message: "delete operation requires a non-empty path",
		});
	}
	const parentPath = path.slice(0, -1);
	const leaf = path[path.length - 1];
	if (leaf === undefined) {
		throw new DeltaPathError({
			reason: "empty_path_forbidden",
			message: "delete operation requires a non-empty path",
		});
	}
	return updateAtPath(root, parentPath, "d", 0, (parent) => {
		if (Array.isArray(parent)) {
			if (typeof leaf !== "number" || !Number.isSafeInteger(leaf)) {
				throw new DeltaApplyError({
					op: "d",
					path,
					message: `cannot delete non-integer index on array: ${String(leaf)}`,
				});
			}
			if (leaf < 0 || leaf >= parent.length) {
				throw new DeltaApplyError({
					op: "d",
					path,
					message: `array delete index ${String(leaf)} out of bounds for length ${String(parent.length)}`,
				});
			}
			const nextArr = parent.slice();
			nextArr.splice(leaf, 1);
			return nextArr;
		}
		if (isPlainObject(parent)) {
			if (typeof leaf !== "string") {
				throw new DeltaApplyError({
					op: "d",
					path,
					message: `cannot delete numeric key on object: ${String(leaf)}`,
				});
			}
			if (RESERVED_SEGMENTS.has(leaf)) {
				throw new DeltaPathError({
					reason: "reserved_segment",
					segment: leaf,
					message: `reserved path segment is forbidden: ${leaf}`,
				});
			}
			if (!Object.hasOwn(parent, leaf)) {
				throw new DeltaApplyError({
					op: "d",
					path,
					message: `cannot delete missing property: ${leaf}`,
				});
			}
			const nextObj = clonePlainObject(parent);
			delete nextObj[leaf];
			return nextObj;
		}
		throw new DeltaApplyError({
			op: "d",
			path,
			message: "delete parent target is not an object or array",
		});
	});
}

export function applyImmutable<T = unknown>(
	state: T,
	batch: DeltaBatch,
	limits: DeltaLimits = DEFAULT_DELTA_LIMITS,
): unknown {
	validateDeltaBatch(batch, limits);
	let current: unknown = state;
	for (const op of batch.ops) {
		switch (op.op) {
			case "r":
				current = op.value;
				break;
			case "s": {
				const path = batch.pathTable[op.path];
				if (path === undefined) {
					throw new DeltaPathError({
						reason: "path_id_out_of_range",
						pathId: op.path,
						message: `delta path id out of range: ${String(op.path)}`,
					});
				}
				current = setAtPath(current, path, op.value);
				break;
			}
			case "d": {
				const path = batch.pathTable[op.path];
				if (path === undefined) {
					throw new DeltaPathError({
						reason: "path_id_out_of_range",
						pathId: op.path,
						message: `delta path id out of range: ${String(op.path)}`,
					});
				}
				current = deleteAtPath(current, path);
				break;
			}
			case "a": {
				const path = batch.pathTable[op.path];
				if (path === undefined) {
					throw new DeltaPathError({
						reason: "path_id_out_of_range",
						pathId: op.path,
						message: `delta path id out of range: ${String(op.path)}`,
					});
				}
				current = updateAtPath(current, path, "a", 0, (target) => {
					if (typeof target !== "string") {
						throw new DeltaApplyError({
							op: "a",
							path,
							message: "append-text target is not a string",
						});
					}
					return op.text.length === 0 ? target : target + op.text;
				});
				break;
			}
			case "t": {
				const path = batch.pathTable[op.path];
				if (path === undefined) {
					throw new DeltaPathError({
						reason: "path_id_out_of_range",
						pathId: op.path,
						message: `delta path id out of range: ${String(op.path)}`,
					});
				}
				current = updateAtPath(current, path, "t", 0, (target) => {
					if (typeof target !== "string") {
						throw new DeltaApplyError({
							op: "t",
							path,
							message: "trim-prefix target is not a string",
						});
					}
					if (
						!Number.isSafeInteger(op.count) ||
						op.count < 0 ||
						op.count > target.length ||
						isInsideSurrogatePair(target, op.count)
					) {
						throw new DeltaInvalidTrimBoundaryError({
							count: op.count,
							length: target.length,
							path,
							message: isInsideSurrogatePair(target, op.count)
								? `trim-prefix count ${String(op.count)} splits a UTF-16 surrogate pair`
								: `trim-prefix count ${String(op.count)} out of UTF-16 bounds [0, ${String(target.length)}]`,
						});
					}
					return op.count === 0 ? target : target.slice(op.count);
				});
				break;
			}
			case "p": {
				const path = batch.pathTable[op.path];
				if (path === undefined) {
					throw new DeltaPathError({
						reason: "path_id_out_of_range",
						pathId: op.path,
						message: `delta path id out of range: ${String(op.path)}`,
					});
				}
				current = updateAtPath(current, path, "p", 0, (target) => {
					if (!Array.isArray(target)) {
						throw new DeltaApplyError({ op: "p", path, message: "splice target is not an array" });
					}
					if (
						op.index < 0 ||
						op.index > target.length ||
						op.deleteCount < 0 ||
						op.index + op.deleteCount > target.length
					) {
						throw new DeltaApplyError({
							op: "p",
							path,
							message: `splice bounds index=${String(op.index)} deleteCount=${String(op.deleteCount)} out of range for length ${String(target.length)}`,
						});
					}
					if (op.deleteCount === 0 && op.items.length === 0) return target;
					const nextArr = new Array<unknown>(target.length - op.deleteCount + op.items.length);
					let write = 0;
					for (let i = 0; i < op.index; i++) {
						nextArr[write++] = target[i];
					}
					for (let i = 0; i < op.items.length; i++) {
						nextArr[write++] = op.items[i];
					}
					for (let i = op.index + op.deleteCount; i < target.length; i++) {
						nextArr[write++] = target[i];
					}
					return nextArr;
				});
				break;
			}
			case "m": {
				const path = batch.pathTable[op.path];
				if (path === undefined) {
					throw new DeltaPathError({
						reason: "path_id_out_of_range",
						pathId: op.path,
						message: `delta path id out of range: ${String(op.path)}`,
					});
				}
				current = updateAtPath(current, path, "m", 0, (target) => {
					if (!Array.isArray(target)) {
						throw new DeltaApplyError({ op: "m", path, message: "reorder target is not an array" });
					}
					validatePermutation(op.order, target.length);
					let changed = false;
					for (let i = 0; i < op.order.length; i++) {
						if (op.order[i] !== i) {
							changed = true;
							break;
						}
					}
					if (!changed) return target;
					const nextArr = new Array<unknown>(target.length);
					for (let i = 0; i < op.order.length; i++) {
						const src = op.order[i];
						if (src !== undefined) nextArr[i] = target[src];
					}
					return nextArr;
				});
				break;
			}
		}
	}
	return current;
}

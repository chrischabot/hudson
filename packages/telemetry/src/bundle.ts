import {
	closeSync,
	type Dirent,
	constants as fsConstants,
	fstatSync,
	fsyncSync,
	mkdtempSync,
	readSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import { type FileHandle, opendir, readdir, unlink } from "node:fs/promises";
import { arch, platform, release } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createSha256, hexEncode, sha256 } from "@hudson/protocol/crypto";
import { RequestId, ThreadId } from "@hudson/protocol/ids";
import { sspMethodTable } from "@hudson/protocol/ssp";
import type { SqlTransaction } from "@hudson/shared/sql";
import { Timing } from "@hudson/shared/timing";
import {
	assertPrivateDirectorySync,
	atomicPublishSync,
	ensurePrivateDirectorySync,
	openPrivateFileSync,
	syncDirectorySync,
} from "@hudson/store/fs";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Inflate, Zip, ZipDeflate, type Zippable, zipSync } from "fflate";
import {
	type AuditLedgerService,
	type AuditSignatureVerifier,
	type AuditVerification,
	verifyAuditChain,
} from "./audit.ts";
import { type DoctorService, diagnosticDoctorRow } from "./doctor.ts";
import { logLevelRank } from "./log.ts";
import type { ObservabilityService } from "./observations.ts";
import { crashKind } from "./product.ts";
import {
	createRedactor,
	diagnosticText,
	diagnosticToolName,
	type RedactionValue,
	Redactor,
	type RedactorService,
	scrubHomePaths,
} from "./redact.ts";
import { scrubEmailsLinear } from "./scrub-emails.ts";

const MIB = 1024 * 1024;
const MAX_JS_DATE_MS = 8_640_000_000_000_000;
export const BUNDLE_ARCHIVE_NAME = "bugreport.zip";
export const BUNDLE_MANIFEST_NAME = "manifest.json";
export const BUNDLE_CHUNK_BYTES = MIB;
export const BUNDLE_DEFAULT_MAX_ARCHIVE_BYTES = 32 * MIB;
export const BUNDLE_DEFAULT_MAX_UNCOMPRESSED_BYTES = 64 * MIB;
export const BUNDLE_DEFAULT_WINDOW_MS = 2 * 60 * 60 * 1000;
export const BUNDLE_METADATA_BUDGET_BYTES = 512 * 1024;

export const MINIDUMP_NAME_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.dmp$/iu;
const CRASH_FILE_RE = /^(\d+)\.[0-9a-f]{32}-(runner|daemon|broker|cli)\.json$/u;
const THREAD_ID_GLOBAL_RE = /thr_[0-7][0-9A-HJKMNP-TV-Z]{25}/gu;
const UNSAFE_CONTROL_RE = /\p{Cc}/u;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/u;

const decodeRequestId = Schema.decodeUnknownSync(RequestId);
const decodeThreadId = Schema.decodeUnknownSync(ThreadId);
const isThreadId = Schema.is(ThreadId);

const BundleMemberEntrySchema = Schema.Struct({
	name: Schema.String,
	bytes: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
	sha256: Schema.String,
});

const BundleManifestSchema = Schema.Struct({
	schemaVersion: Schema.Literal(1),
	id: RequestId,
	createdAt: Schema.String,
	since: Schema.String,
	thread: Schema.optionalKey(ThreadId),
	optIns: Schema.Struct({
		transcript: Schema.Boolean,
		minidumps: Schema.Boolean,
	}),
	members: Schema.Array(BundleMemberEntrySchema),
	partial: Schema.Array(Schema.String),
	unavailable: Schema.Array(Schema.String),
});

const decodeBundleManifestOption = Schema.decodeUnknownOption(BundleManifestSchema);

export type DiagnosticBundleErrorCode =
	| "invalid_selection"
	| "invalid_range"
	| "consent_mismatch"
	| "size_limit_exceeded"
	| "integrity_failed"
	| "not_found"
	| "unauthorized"
	| "storage_failed";

export class DiagnosticBundleError extends Data.TaggedError("DiagnosticBundleError")<{
	readonly code: DiagnosticBundleErrorCode;
	readonly message: string;
	readonly cause?: unknown;
}> {}

export interface BundleMemberEntry {
	readonly name: string;
	readonly bytes: number;
	readonly sha256: string;
}

export interface BundleManifest {
	readonly schemaVersion: 1;
	readonly id: RequestId;
	readonly createdAt: string;
	readonly since: string;
	readonly thread?: ThreadId;
	readonly optIns: {
		readonly transcript: boolean;
		readonly minidumps: boolean;
	};
	readonly members: readonly BundleMemberEntry[];
	readonly partial: readonly string[];
	readonly unavailable: readonly string[];
}

export interface BundleDumpSource {
	readonly id: string;
	readonly read: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
}

export interface BundleTranscriptOffer {
	readonly title: string;
	readonly entries: (confirmedTitle: string, signal: AbortSignal) => AsyncIterable<unknown>;
}

export interface BundleContentSources {
	readonly threadTranscript?: (
		thread: ThreadId,
		signal: AbortSignal,
	) => Promise<BundleTranscriptOffer | undefined>;
	readonly minidumps?: (
		signal: AbortSignal,
	) => Promise<
		| readonly BundleDumpSource[]
		| { readonly dumps: readonly BundleDumpSource[]; readonly incomplete: boolean }
	>;
}

export interface BundleSelection {
	readonly thread?: ThreadId;
	readonly since?: number;
	readonly transcript?: { readonly thread: ThreadId; readonly title: string };
	readonly minidumps?: true;
	readonly owner?: string;
}

export interface BundleOffers {
	readonly transcript?: { readonly thread: ThreadId; readonly title: string };
	readonly minidumps?: { readonly count: number };
}

export interface StagedBundleResult {
	readonly id: RequestId;
	readonly directory: string;
	readonly archivePath: string;
	readonly archiveBytes: number;
	readonly manifest: BundleManifest;
	readonly offers: BundleOffers;
	readonly files: readonly BundleMemberEntry[];
	readonly partial: readonly string[];
	readonly unavailable: readonly string[];
}

export interface BundleChunk {
	readonly bytes: Uint8Array;
	readonly offset: number;
	readonly total: number;
}

export interface BundleAuditSummary {
	readonly verification: AuditVerification;
	readonly checkpointCount: number;
	readonly sampledRecords: number;
	readonly byKind: Readonly<Record<string, number>>;
	readonly byOutcome: Readonly<Record<string, number>>;
	readonly scopedToThread?: ThreadId;
}

export interface ThreadBundleMeta {
	readonly thread: ThreadId;
	readonly tables: Readonly<
		Record<string, readonly Readonly<Record<string, string | number | null>>[]>
	>;
	readonly partial: readonly string[];
}

export interface DiagnosticBundlePorts extends BundleContentSources {
	readonly home: string;
	readonly requestId: () => RequestId;
	readonly versions?: Partial<Record<"app" | "daemon" | "runner" | "engine" | "electron", string>>;
	readonly workspace?: string;
	readonly ownerPatterns?: readonly RegExp[];
	readonly extraDiagnosticKeys?: readonly string[];
	readonly maxArchiveBytes?: number;
	readonly maxUncompressedBytes?: number;
	readonly threadMeta?: (
		thread: ThreadId,
		signal: AbortSignal,
	) => Promise<ThreadBundleMeta | undefined>;
	readonly configuration?: (
		signal: AbortSignal,
	) => Promise<{ readonly settingsRevision?: number; readonly settings: Record<string, unknown> }>;
	readonly audit?: Pick<AuditLedgerService, "append" | "query" | "checkpoints" | "verify">;
	readonly verifySignature?: AuditSignatureVerifier;
	readonly doctor?: Pick<DoctorService, "run">;
	readonly observability?: Pick<ObservabilityService, "querySpans" | "queryMetrics">;
	readonly threads?: (signal: AbortSignal) => Promise<readonly ThreadId[]>;
	readonly daemonRing?: (signal: AbortSignal) => Promise<Uint8Array | undefined>;
	readonly runnerRing?: (thread: ThreadId, signal: AbortSignal) => Promise<Uint8Array | undefined>;
}

export interface DiagnosticBundleService {
	readonly create: (
		selection?: BundleSelection,
	) => Effect.Effect<StagedBundleResult, DiagnosticBundleError>;
	readonly readChunk: (
		id: string,
		offset: number,
	) => Effect.Effect<BundleChunk, DiagnosticBundleError>;
}

export class DiagnosticBundle extends Context.Service<DiagnosticBundle, DiagnosticBundleService>()(
	"@hudson/telemetry/DiagnosticBundle",
) {}

function isEnoent(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isMissing(error: unknown): boolean {
	return isEnoent(error) || (error instanceof Error && "cause" in error && isEnoent(error.cause));
}

function toBundleError(
	error: unknown,
	fallback: DiagnosticBundleErrorCode = "storage_failed",
): DiagnosticBundleError {
	if (error instanceof DiagnosticBundleError) return error;
	return new DiagnosticBundleError({
		code: fallback,
		message: error instanceof Error ? error.message : String(error),
		cause: error,
	});
}

function compareMemberNames(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

function clampZipDate(timestampMs: number): Date {
	return new Date(Math.min(Date.UTC(2099, 11, 31), Math.max(Date.UTC(1980, 0, 2), timestampMs)));
}

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function isSafeBundleMemberName(name: string): boolean {
	if (typeof name !== "string" || name.length === 0 || name.length > 255) {
		return false;
	}
	if (
		name.startsWith("/") ||
		name.endsWith("/") ||
		name.includes("\\") ||
		name.includes(":") ||
		UNSAFE_CONTROL_RE.test(name) ||
		WINDOWS_DRIVE_RE.test(name)
	) {
		return false;
	}
	const segments = name.split("/");
	for (const segment of segments) {
		if (segment.length === 0 || segment === "." || segment === "..") {
			return false;
		}
	}
	return true;
}

function assertSafeBundleMemberName(name: string): void {
	if (!isSafeBundleMemberName(name)) {
		throw new DiagnosticBundleError({
			code: "invalid_selection",
			message: `Unsafe diagnostic bundle member path: ${JSON.stringify(name)}`,
		});
	}
}

function resolveSafeMemberPath(root: string, name: string): string {
	assertSafeBundleMemberName(name);
	const resolvedRoot = resolve(root);
	const target = resolve(resolvedRoot, name);
	if (target !== resolvedRoot && !target.startsWith(`${resolvedRoot}${sep}`)) {
		throw new DiagnosticBundleError({
			code: "invalid_selection",
			message: `Bundle member escapes staging root: ${JSON.stringify(name)}`,
		});
	}
	return target;
}

function scopeForeignThreadIds(value: string, thread: ThreadId | undefined): string {
	if (!thread) return value;
	return value.replace(THREAD_ID_GLOBAL_RE, (candidate) =>
		candidate !== thread && isThreadId(candidate) ? "[other thread]" : candidate,
	);
}

function applyPatternList(text: string, patterns: readonly RegExp[]): string {
	let current = text;
	for (const pattern of patterns) {
		const flags = pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`;
		const re = new RegExp(pattern.source, flags);
		current = current.replace(re, "[REDACTED]");
	}
	return current;
}

function createBundleScrubber(
	redactor: RedactorService,
	options: {
		readonly workspace?: string;
		readonly ownerPatterns?: readonly RegExp[];
		readonly extraDiagnosticKeys?: readonly string[];
	},
): {
	readonly scrubString: (text: string) => string;
	readonly scrubValue: (value: RedactionValue) => RedactionValue;
	readonly scrubText: (text: string) => string;
} {
	const extraKeys = new Set((options.extraDiagnosticKeys ?? []).map((key) => key.toLowerCase()));
	const ownerPatterns = options.ownerPatterns ?? [];
	const workspacePatterns: RegExp[] = [];
	if (options.workspace) {
		const normalizedWorkspace = resolve(options.workspace).replace(/[\\/]+$/u, "");
		if (normalizedWorkspace.length > 0) {
			const candidates = new Set<string>([normalizedWorkspace]);
			const homeRelative = scrubHomePaths(normalizedWorkspace).replace(/[\\/]+$/u, "");
			if (
				homeRelative !== normalizedWorkspace &&
				(homeRelative.startsWith("~/") || homeRelative.startsWith("~\\"))
			) {
				candidates.add(homeRelative);
			}
			const ordered = [...candidates].sort((a, b) => b.length - a.length);
			for (const candidate of ordered) {
				workspacePatterns.push(new RegExp(`${escapeRegExp(candidate)}(?![A-Za-z0-9_-])`, "gu"));
			}
		}
	}

	const scrubString = (text: string): string => {
		let result = text.toWellFormed();
		// invariant(01-effect-v4-core-layers-protocol-store §RedactorLive): replace both absolute and home-relative (~) workspace paths with strict segment boundaries BEFORE home scrubbing so nested workspaces never leak and sibling paths stay intact.
		for (const pattern of workspacePatterns) {
			result = result.replace(pattern, "<workspace>");
		}
		result = scrubEmailsLinear(scrubHomePaths(result));
		result = redactor.scrubMailText(result);
		if (ownerPatterns.length > 0) {
			result = applyPatternList(result, ownerPatterns);
		}
		return redactor.diagnostic(result);
	};

	const scrubValue = (value: RedactionValue): RedactionValue => {
		const walk = (node: RedactionValue): RedactionValue => {
			if (typeof node === "string") return scrubString(node);
			if (node === null || typeof node !== "object") return node;
			if (Array.isArray(node)) {
				return node.map((item) => walk(item));
			}
			const out: Record<string, RedactionValue> = {};
			for (const [k, v] of Object.entries(node)) {
				const cleanKey = scrubString(k);
				if (extraKeys.has(cleanKey.toLowerCase())) {
					out[cleanKey] = "[REDACTED]";
				} else {
					out[cleanKey] = walk(v);
				}
			}
			return out;
		};
		return redactor.diagnostic(walk(value));
	};

	const scrubText = (text: string): string => {
		const cleaned = diagnosticText(text, redactor);
		return scrubString(cleaned);
	};

	return { scrubString, scrubValue, scrubText };
}

interface PrivateFdHandle {
	readonly stat: () => Promise<{ readonly size: number; readonly nlink: number }>;
	readonly read: (
		buffer: Uint8Array,
		offset: number,
		length: number,
		position: number,
	) => Promise<{ readonly bytesRead: number }>;
	readonly readFile: (options?: { readonly signal?: AbortSignal }) => Promise<Buffer>;
	readonly write: (
		buffer: Uint8Array,
		offset: number,
		length: number,
		position: number,
	) => Promise<{ readonly bytesWritten: number }>;
	readonly writeFile: (
		chunk: Uint8Array,
		options?: { readonly signal?: AbortSignal },
	) => Promise<void>;
	readonly sync: () => Promise<void>;
	readonly close: () => Promise<void>;
}

function yieldEventLoop(): Promise<void> {
	return new Promise((resolveYield) => {
		setImmediate(resolveYield);
	});
}

function wrapPrivateFd(fd: number): PrivateFdHandle {
	let closed = false;
	let appendOffset = 0;
	let opsSinceYield = 0;
	const maybeYield = async (): Promise<void> => {
		opsSinceYield += 1;
		if (opsSinceYield >= 4) {
			opsSinceYield = 0;
			await yieldEventLoop();
		}
	};
	return {
		stat: async () => {
			const info = fstatSync(fd);
			return { size: info.size, nlink: info.nlink };
		},
		read: async (buffer, offset, length, position) => {
			await maybeYield();
			const bytesRead = readSync(fd, buffer, offset, length, position);
			return { bytesRead };
		},
		readFile: async (options) => {
			const info = fstatSync(fd);
			const out = Buffer.allocUnsafe(info.size);
			let offset = 0;
			while (offset < info.size) {
				options?.signal?.throwIfAborted();
				await maybeYield();
				const n = readSync(fd, out, offset, Math.min(64 * 1024, info.size - offset), offset);
				if (n === 0) break;
				offset += n;
			}
			return out.subarray(0, offset);
		},
		write: async (buffer, offset, length, position) => {
			await maybeYield();
			const bytesWritten = writeSync(fd, buffer, offset, length, position);
			return { bytesWritten };
		},
		writeFile: async (chunk, options) => {
			let offset = 0;
			while (offset < chunk.byteLength) {
				options?.signal?.throwIfAborted();
				await maybeYield();
				const n = writeSync(fd, chunk, offset, chunk.byteLength - offset, appendOffset);
				if (n === 0) throw new Error("Write to private file descriptor made no progress");
				offset += n;
				appendOffset += n;
			}
		},
		sync: async () => {
			fsyncSync(fd);
		},
		close: async () => {
			if (closed) return;
			closed = true;
			closeSync(fd);
		},
	};
}

async function openPrivateFileHandle(
	path: string,
	flags: number,
	stopAt?: string,
): Promise<PrivateFdHandle | undefined> {
	// invariant(10 §2.26.6): operate directly on the validated descriptor returned by openPrivateFileSync without closing and reopening by path so TOCTOU symlink swaps are impossible.
	try {
		return wrapPrivateFd(openPrivateFileSync(path, flags, stopAt));
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
}

async function* directoryEntries(
	path: string,
	signal: AbortSignal,
): AsyncGenerator<Dirent<string>> {
	signal.throwIfAborted();
	let dir: Awaited<ReturnType<typeof opendir>>;
	try {
		assertPrivateDirectorySync(path);
		dir = await opendir(path);
	} catch (error) {
		if (isMissing(error)) return;
		throw error;
	}
	for await (const entry of dir) {
		signal.throwIfAborted();
		yield entry;
	}
}

export async function diagnosticLogFiles(
	directory: string,
	source: string,
	signal: AbortSignal,
): Promise<{ readonly name: string; readonly generation: number }[]> {
	const files: { readonly name: string; readonly generation: number }[] = [];
	for await (const entry of directoryEntries(directory, signal)) {
		if (!entry.isFile()) continue;
		const [stem, ext, generation, ...rest] = entry.name.split(".");
		if (
			stem !== source ||
			ext !== "log" ||
			rest.length > 0 ||
			(generation !== undefined && !/^[1-9][0-9]*$/u.test(generation))
		) {
			continue;
		}
		files.push({ name: entry.name, generation: Number(generation ?? 0) });
	}
	return files.sort((a, b) => a.generation - b.generation);
}

export function crashFile(
	name: string,
): { readonly id: string; readonly occurredAt: number; readonly process: string } | undefined {
	const match = CRASH_FILE_RE.exec(name);
	if (!match) return undefined;
	const occurredAt = Number(match[1]);
	if (!Number.isSafeInteger(occurredAt)) return undefined;
	return { id: name, occurredAt, process: match[2] ?? "daemon" };
}

export async function recentCrashFiles(
	directory: string,
	from: number,
	to: number,
	limit: number,
	signal: AbortSignal,
): Promise<{ readonly id: string; readonly occurredAt: number; readonly process: string }[]> {
	const rows: { readonly id: string; readonly occurredAt: number; readonly process: string }[] = [];
	const newest = (
		a: { readonly id: string; readonly occurredAt: number },
		b: { readonly id: string; readonly occurredAt: number },
	) => b.occurredAt - a.occurredAt || a.id.localeCompare(b.id);
	for await (const entry of directoryEntries(directory, signal)) {
		const row = entry.isFile() ? crashFile(entry.name) : undefined;
		if (!row || row.occurredAt < from || row.occurredAt > to) continue;
		rows.push(row);
		if (Number.isFinite(limit) && rows.length > 2 * limit) {
			rows.sort(newest);
			rows.length = limit;
		}
	}
	return rows.sort(newest).slice(0, Number.isFinite(limit) ? limit : rows.length);
}

export async function pruneCrashRecords(
	home: string,
	cutoff: number,
	signal: AbortSignal,
): Promise<void> {
	for (const directory of [join(home, "crashes"), join(home, "crashes", "pending")]) {
		for await (const entry of directoryEntries(directory, signal)) {
			const record = entry.isFile() ? crashFile(entry.name) : undefined;
			if (!record || record.occurredAt >= cutoff) continue;
			signal.throwIfAborted();
			await unlink(join(directory, entry.name)).catch((error: unknown) => {
				if (!isEnoent(error)) throw error;
			});
		}
	}
}

export async function eraseThreadCrashRecords(
	home: string,
	thread: ThreadId,
	signal: AbortSignal,
): Promise<void> {
	const needle = Buffer.from(thread);
	const erased = Buffer.from("[thread identifier was erased]");
	if (erased.length !== needle.length) {
		throw new Error("Unexpected thread identifier width");
	}
	const published = join(home, "crashes");
	for (const directory of [join(published, "pending"), published]) {
		let removed = false;
		for await (const entry of directoryEntries(directory, signal)) {
			if (!entry.isFile() || !crashFile(entry.name)) continue;
			const path = join(directory, entry.name);
			const file = await openPrivateFileHandle(path, fsConstants.O_RDWR);
			if (!file) continue;
			try {
				const bytes = await file.readFile({ signal });
				let offset = bytes.indexOf(needle);
				if (offset === -1) continue;
				let record: unknown;
				try {
					record = JSON.parse(bytes.toString("utf8"));
				} catch (error) {
					if (!(error instanceof SyntaxError)) throw error;
				}
				if (
					record &&
					typeof record === "object" &&
					"thread" in record &&
					record.thread === thread
				) {
					await unlink(path).catch((error: unknown) => {
						if (!isEnoent(error)) throw error;
					});
					removed = true;
					continue;
				}
				if ((await file.stat()).nlink > 1) {
					throw new Error("Crash record has multiple hard links");
				}
				// invariant(10 §2.26.6): overwrite only this thread identifier in place while holding the descriptor so concurrent thread erasures preserve each other's changes.
				while (offset !== -1) {
					signal.throwIfAborted();
					let written = 0;
					while (written < erased.length) {
						const { bytesWritten } = await file.write(
							erased,
							written,
							erased.length - written,
							offset + written,
						);
						if (!bytesWritten) throw new Error("Crash record erasure made no progress");
						written += bytesWritten;
					}
					offset = bytes.indexOf(needle, offset + needle.length);
				}
				await file.sync();
			} finally {
				await file.close();
			}
		}
		if (removed) syncDirectorySync(directory);
	}
}

export async function readDiagnosticBytes(
	file: Pick<FileHandle, "read"> | Pick<PrivateFdHandle, "read">,
	start: number,
	size: number,
	signal: AbortSignal,
): Promise<Buffer> {
	const buffer = Buffer.alloc(size);
	let offset = 0;
	while (offset < size) {
		signal.throwIfAborted();
		const { bytesRead } = await file.read(
			buffer,
			offset,
			Math.min(64 * 1024, size - offset),
			start + offset,
		);
		if (!bytesRead) break;
		offset += bytesRead;
	}
	return buffer.subarray(0, offset);
}

export async function readBundleInput(
	directory: string,
	name: string,
	bytes: number,
	tail: boolean,
	signal: AbortSignal,
): Promise<
	{ readonly text: string; readonly partial: boolean; readonly bytes: number } | undefined
> {
	signal.throwIfAborted();
	try {
		assertPrivateDirectorySync(directory);
	} catch (error) {
		if (isMissing(error)) return undefined;
		throw error;
	}
	const file = await openPrivateFileHandle(join(directory, name), fsConstants.O_RDONLY);
	if (!file) return undefined;
	try {
		const info = await file.stat();
		if (info.nlink !== 1) throw new Error("Diagnostic source has multiple hard links");
		if (!tail && info.size > bytes) return { text: "", partial: true, bytes: 0 };
		const size = Math.min(bytes, info.size);
		const start = info.size - size;
		const loaded = await readDiagnosticBytes(file, start, size, signal);
		const newline = loaded.indexOf(10);
		return {
			text: start
				? newline === -1
					? ""
					: loaded.toString("utf8", newline + 1)
				: loaded.toString("utf8"),
			partial: start > 0 || loaded.length !== size,
			bytes: loaded.length,
		};
	} finally {
		await file.close();
	}
}

const LOG_ALLOWLIST_FIELDS = [
	"t",
	"lvl",
	"src",
	"msg",
	"host",
	"thread",
	"conv",
	"sub",
	"durationMs",
	"count",
	"bytes",
	"extension",
	"taskId",
	"hostCallback",
	"policyHook",
	"policyInstalled",
	"trace",
	"span",
	"path",
] as const;

export function* logRows(
	text: string,
	source: string,
	since: number,
	to: number,
	redactor: Pick<RedactorService, "diagnostic">,
	thread?: string,
	onMalformedLine?: () => void,
): Generator<Record<string, RedactionValue>> {
	for (const line of text.split("\n")) {
		if (!line) continue;
		let value: unknown;
		try {
			value = JSON.parse(line);
		} catch {
			if (onMalformedLine) {
				onMalformedLine();
				continue;
			}
			throw new SyntaxError("Invalid structured diagnostic log JSON");
		}
		if (!value || typeof value !== "object" || Array.isArray(value)) {
			if (onMalformedLine) {
				onMalformedLine();
				continue;
			}
			throw new Error("Invalid structured diagnostic log");
		}
		const row = value as Record<string, RedactionValue>;
		if (
			row.src !== source ||
			typeof row.t !== "number" ||
			!(row.t >= since && row.t <= to) ||
			(thread !== undefined && row.thread !== thread)
		) {
			continue;
		}
		const fields: Record<string, RedactionValue> = {};
		if (diagnosticToolName(row.tool)) fields.tool = row.tool;
		for (const key of LOG_ALLOWLIST_FIELDS) {
			const item = row[key];
			if (typeof item === "string" || typeof item === "number" || typeof item === "boolean") {
				fields[key] = item;
			}
		}
		if (
			row.err &&
			typeof row.err === "object" &&
			!Array.isArray(row.err) &&
			"kind" in row.err &&
			"message" in row.err &&
			typeof row.err.kind === "string" &&
			typeof row.err.message === "string"
		) {
			fields.err = { kind: row.err.kind, message: diagnosticText(row.err.message, redactor) };
		}
		yield fields;
	}
}

export function crashRow(
	text: string,
	since: number,
	to: number,
	redactor: Pick<RedactorService, "diagnostic">,
	thread?: string,
): Record<string, RedactionValue> | undefined {
	const value: unknown = JSON.parse(text);
	if (
		!value ||
		typeof value !== "object" ||
		!("schemaVersion" in value) ||
		value.schemaVersion !== 1
	) {
		throw new Error("Invalid diagnostic crash record");
	}
	const row = value as Record<string, RedactionValue>;
	if (thread && row.process === "runner" && row.thread !== thread) return undefined;
	const fields: Record<string, RedactionValue> = {};
	for (const key of [
		"schemaVersion",
		"requestId",
		"occurredAt",
		"process",
		"pid",
		"bootId",
		"processStart",
		"exitCode",
		"signal",
		"buildId",
		"thread",
		"runnerInstanceId",
		"residency",
		"runnerLogStatus",
	]) {
		const item = row[key];
		if (item === null || typeof item === "string" || typeof item === "number") {
			fields[key] = item;
		}
	}
	if (typeof row.stderr === "string") {
		fields.stderr = diagnosticText(row.stderr, redactor);
	}
	if (typeof row.runnerLog === "string" && typeof row.thread === "string") {
		const retained: string[] = [];
		for (const entry of logRows(
			row.runnerLog,
			"runner",
			since,
			to,
			redactor,
			row.thread,
			() => undefined,
		)) {
			retained.push(JSON.stringify(redactor.diagnostic(entry)));
		}
		fields.runnerLog = retained.join("\n");
	}
	return fields;
}

const THREAD_META_COLUMNS: Readonly<Record<string, readonly string[]>> = Object.freeze({
	hudson_schema: ["component", "version", "min_reader_version"],
	thread_capabilities: ["name", "min_version"],
	thread_conversations: [
		"id",
		"parent_conversation_id",
		"parent_entry_id",
		"owner_conversation_id",
		"owner_task_id",
		"created_ms",
	],
	thread_meta: [
		"singleton",
		"thread_id",
		"account_id",
		"kind",
		"lifecycle",
		"title_source",
		"active_conversation_id",
		"project_id",
		"staff_id",
		"role",
		"inference_profile_id",
		"compaction_profile",
		"work_kind",
		"pinned",
		"next_record_id",
		"next_commit_seq",
		"writer_epoch",
		"placement_epoch",
		"host_id",
		"placement_state",
		"migration_id",
		"peer_host_id",
		"clean_close",
		"open_count",
		"created_ms",
		"updated_ms",
		"archived_ms",
		"last_visited_ms",
	],
	thread_tasks: [
		"id",
		"conversation_id",
		"owner_task_id",
		"kind",
		"definition_version",
		"status",
		"phase",
		"background",
		"abort_requested",
		"wake_at_ms",
		"restart_count",
		"created_ms",
		"updated_ms",
	],
	thread_submissions: [
		"id",
		"conversation_id",
		"request_id",
		"kind",
		"status",
		"placed_entry_id",
		"settled_answer_entry_id",
		"created_ms",
		"settled_ms",
	],
	thread_workspaces: ["conversation_id", "kind", "repo_commit", "repo_branch", "updated_ms"],
	thread_branches: [
		"conversation_id",
		"parent_conversation_id",
		"parent_entry_id",
		"shadow_commit_sha",
		"created_ms",
	],
	thread_blobs: [
		"sha256",
		"bytes",
		"media_type",
		"origin",
		"width",
		"height",
		"created_ms",
		"expires_ms",
	],
	thread_blob_refs: ["entry_id", "sha256", "role"],
	thread_commands: [
		"cmd_id",
		"conversation_id",
		"task_id",
		"mode",
		"background",
		"host_id",
		"started_ms",
		"deadline_ms",
		"state",
		"exit_code",
		"ended_ms",
		"out_bytes",
		"out_sha256",
	],
	thread_interactions: [
		"id",
		"conversation_id",
		"kind",
		"audience",
		"status",
		"revision",
		"task_id",
		"wait",
		"urgency",
		"created_ms",
		"expires_ms",
		"remind_ms",
		"resolved_ms",
		"delivered_ms",
	],
	thread_context: [
		"conversation_id",
		"prefix_epoch",
		"last_request_ms",
		"last_input_tokens",
		"last_cached_tokens",
		"est_ratio",
		"compactions",
		"last_compaction_ms",
		"last_compaction_method",
	],
	thread_usage_attempts: [
		"id",
		"conversation_id",
		"task_id",
		"attempt",
		"provider_id",
		"model_id",
		"outcome",
		"input_tokens",
		"output_tokens",
		"cached_tokens",
		"reasoning_tokens",
		"created_ms",
	],
	thread_carry: ["seq", "delivery_id", "kind", "received_ms", "migration_id", "applied_ms"],
});

export function readThreadBundleMeta(
	tx: Pick<SqlTransaction, "get" | "all">,
	thread: ThreadId,
): Effect.Effect<ThreadBundleMeta, DiagnosticBundleError> {
	return Effect.gen(function* () {
		const ownerOpt = yield* tx.get<{ thread_id: string }>(
			"SELECT thread_id FROM thread_meta WHERE singleton = 1",
		);
		if (Option.isNone(ownerOpt) || ownerOpt.value.thread_id !== thread) {
			return yield* Effect.fail(
				new DiagnosticBundleError({
					code: "consent_mismatch",
					message: "Thread metadata does not belong to the selected thread",
				}),
			);
		}
		const present = yield* tx.all<{ name: string }>(
			"SELECT name FROM sqlite_schema WHERE type = 'table' AND (name = 'hudson_schema' OR name GLOB 'thread_*') ORDER BY name",
		);
		const tables: Record<string, Record<string, string | number | null>[]> = {};
		const partial: string[] = [];
		const tableBudget = Math.floor(
			BUNDLE_METADATA_BUDGET_BYTES / Object.keys(THREAD_META_COLUMNS).length,
		);

		for (const { name } of present) {
			if (name === "thread_fts" || name.startsWith("thread_fts_") || name === "thread_entries") {
				continue;
			}
			const allowedCols = THREAD_META_COLUMNS[name];
			if (!allowedCols) {
				if (!partial.includes("other tables")) partial.push("other tables");
				continue;
			}
			const schemaCols = yield* tx.all<{ name: string; pk: number }>(
				"SELECT name, pk FROM pragma_table_info(?)",
				name,
			);
			const fields = allowedCols.filter((col) => schemaCols.some((row) => row.name === col));
			if (fields.length === 0) {
				partial.push(name);
				continue;
			}
			const primary = schemaCols
				.filter((row) => row.pk > 0)
				.sort((a, b) => a.pk - b.pk)
				.map((row) => row.name);
			const orderCols = primary.filter((key) => fields.includes(key));
			const sortSql = orderCols.length > 0 ? ` ORDER BY ${orderCols.join(",")}` : "";
			const rows: Record<string, string | number | null>[] = [];
			tables[name] = rows;
			let remaining = tableBudget;
			for (let offset = 0; ; offset += 64) {
				const batch = yield* tx.all<Record<string, string | number | null>>(
					`SELECT ${fields.join(",")} FROM ${name}${sortSql} LIMIT 64 OFFSET ?`,
					offset,
				);
				for (const row of batch) {
					const size = Buffer.byteLength(JSON.stringify(row)) + 1;
					if (size > remaining) {
						partial.push(name);
						remaining = 0;
						break;
					}
					rows.push(row);
					remaining -= size;
				}
				if (batch.length < 64 || remaining <= 0) break;
			}
		}
		return { thread, tables, partial };
	}).pipe(Effect.mapError((error) => toBundleError(error)));
}

export type DiagnosticsThreadQuery =
	| { readonly kind: "meta" }
	| { readonly kind: "offer" }
	| {
			readonly kind: "page";
			readonly title: string;
			readonly after: number;
			readonly through?: number;
	  };

export type DiagnosticsThreadBody =
	| { readonly kind: "meta"; readonly meta: ThreadBundleMeta }
	| { readonly kind: "offer"; readonly title: string | null }
	| {
			readonly kind: "page";
			readonly through: number;
			readonly rows: readonly { readonly id: number; readonly record: string }[];
	  };

export interface BundleThreadDatabase {
	readonly readTransaction: <A, E>(
		work: (tx: Pick<SqlTransaction, "get" | "all">) => Effect.Effect<A, E>,
	) => Effect.Effect<A, E | unknown>;
}

export function readBundleThread(
	database: BundleThreadDatabase,
	thread: ThreadId,
	query: DiagnosticsThreadQuery,
): Effect.Effect<DiagnosticsThreadBody, DiagnosticBundleError> {
	return database
		.readTransaction((tx) =>
			Effect.gen(function* () {
				if (query.kind === "meta") {
					const meta = yield* readThreadBundleMeta(tx, thread);
					return { kind: "meta" as const, meta };
				}
				const ownerOpt = yield* tx.get<{ title: string | null }>(
					"SELECT title FROM thread_meta WHERE singleton = 1 AND thread_id = ?",
					thread,
				);
				const title = Option.isSome(ownerOpt) ? ownerOpt.value.title : null;
				if (query.kind === "offer") {
					return { kind: "offer" as const, title };
				}
				if (!title || title !== query.title) {
					return yield* Effect.fail(
						new DiagnosticBundleError({
							code: "consent_mismatch",
							message: "The selected thread title changed",
						}),
					);
				}
				const maxOpt = yield* tx.get<{ value: number }>(
					"SELECT coalesce(max(id), 0) AS value FROM thread_entries",
				);
				const through = query.through ?? (Option.isSome(maxOpt) ? maxOpt.value.value : 0);
				const rows = yield* tx.all<{ id: number; record: string }>(
					"SELECT id, payload_json AS record FROM thread_entries WHERE id > ? AND id <= ? ORDER BY id LIMIT 16",
					query.after,
					through,
				);
				if (query.after < through && rows.length === 0) {
					return yield* Effect.fail(
						new DiagnosticBundleError({
							code: "integrity_failed",
							message: "The transcript changed during collection",
						}),
					);
				}
				return { kind: "page" as const, through, rows };
			}),
		)
		.pipe(Effect.mapError((error) => toBundleError(error)));
}

export async function bundleTranscriptFrom(
	read: (query: DiagnosticsThreadQuery, signal: AbortSignal) => Promise<DiagnosticsThreadBody>,
	signal: AbortSignal,
): Promise<BundleTranscriptOffer | undefined> {
	const result = await read({ kind: "offer" }, signal);
	if (result.kind !== "offer") throw new Error("Unexpected transcript offer");
	if (!result.title) return undefined;
	return {
		title: result.title,
		async *entries(title: string, active: AbortSignal) {
			let after = 0;
			let through: number | undefined;
			do {
				active.throwIfAborted();
				const page = await read(
					{
						kind: "page",
						title,
						after,
						...(through !== undefined ? { through } : {}),
					},
					active,
				);
				if (page.kind !== "page" || (through !== undefined && page.through !== through)) {
					throw new Error("Unexpected transcript page");
				}
				through = page.through;
				if (page.rows.length === 0 && after < through) {
					throw new Error("Incomplete transcript page");
				}
				for (const row of page.rows) {
					if (row.id <= after || row.id > through) {
						throw new Error("Transcript cursor did not advance");
					}
					after = row.id;
					yield JSON.parse(row.record) as unknown;
				}
			} while (after < through);
		},
	};
}

export async function desktopMinidumpInventory(
	root: string,
	signal: AbortSignal,
): Promise<{ readonly dumps: readonly BundleDumpSource[]; readonly incomplete: boolean }> {
	let incomplete = false;
	const dumps = new Map<string, BundleDumpSource>();
	for (const child of ["", "completed", "pending", "reports"]) {
		signal.throwIfAborted();
		const directory = join(root, child);
		let entries: Dirent<string>[];
		try {
			assertPrivateDirectorySync(root);
			if (child) assertPrivateDirectorySync(directory);
			entries = await readdir(directory, { withFileTypes: true });
		} catch (error) {
			signal.throwIfAborted();
			if (!isMissing(error)) incomplete = true;
			if (!child) break;
			continue;
		}
		for (const entry of entries) {
			signal.throwIfAborted();
			const id = entry.name;
			if (!MINIDUMP_NAME_RE.test(id) || dumps.has(id)) continue;
			if (!entry.isFile()) {
				incomplete = true;
				continue;
			}
			try {
				const handle = await openPrivateFileHandle(join(directory, id), fsConstants.O_RDONLY);
				if (!handle) {
					incomplete = true;
					continue;
				}
				try {
					if ((await handle.stat()).nlink !== 1) {
						incomplete = true;
						continue;
					}
				} finally {
					await handle.close();
				}
			} catch {
				signal.throwIfAborted();
				incomplete = true;
				continue;
			}
			dumps.set(id, {
				id,
				async *read(active) {
					active.throwIfAborted();
					assertPrivateDirectorySync(root);
					if (child) assertPrivateDirectorySync(directory);
					const file = await openPrivateFileHandle(join(directory, id), fsConstants.O_RDONLY);
					if (!file) throw new Error("Minidump disappeared during collection");
					try {
						const { size, nlink } = await file.stat();
						if (nlink !== 1) throw new Error("Minidump has multiple links");
						const buffer = Buffer.allocUnsafe(64 * 1024);
						let offset = 0;
						while (offset < size) {
							active.throwIfAborted();
							const { bytesRead } = await file.read(
								buffer,
								0,
								Math.min(buffer.length, size - offset),
								offset,
							);
							if (!bytesRead) throw new Error("Minidump changed during collection");
							offset += bytesRead;
							yield Uint8Array.from(buffer.subarray(0, bytesRead));
						}
					} finally {
						await file.close();
					}
				},
			});
		}
	}
	return {
		dumps: [...dumps.values()].sort((a, b) => compareMemberNames(a.id, b.id)),
		incomplete,
	};
}

export async function writeBundleArchive(
	directory: string,
	members: readonly { readonly name: string; readonly bytes: number; readonly sha256?: string }[],
	timestampMs: number,
	maxArchiveBytes: number,
	signal: AbortSignal,
): Promise<number> {
	signal.throwIfAborted();
	for (const member of members) {
		assertSafeBundleMemberName(member.name);
	}
	const orderedMembers = [...members].sort((a, b) => compareMemberNames(a.name, b.name));
	const archivePath = join(directory, BUNDLE_ARCHIVE_NAME);
	const openedOutput = await openPrivateFileHandle(
		archivePath,
		fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
		directory,
	);
	if (!openedOutput) {
		throw new DiagnosticBundleError({
			code: "storage_failed",
			message: "Failed to create diagnostic archive file",
		});
	}
	const output = openedOutput;
	const pending: Uint8Array[] = [];
	let zipCallbackError: unknown;
	const zip = new Zip((error, bytes) => {
		if (error) {
			zipCallbackError = error;
			return;
		}
		pending.push(bytes);
	});
	const buffer = Buffer.allocUnsafe(64 * 1024);
	let written = 0;

	async function flushPending(): Promise<void> {
		if (zipCallbackError !== undefined) throw zipCallbackError;
		for (const chunk of pending) {
			signal.throwIfAborted();
			if (written + chunk.byteLength > maxArchiveBytes) {
				throw new DiagnosticBundleError({
					code: "size_limit_exceeded",
					message: `Diagnostic archive exceeds maximum allowed size of ${maxArchiveBytes} bytes`,
				});
			}
			await output.writeFile(chunk, { signal });
			written += chunk.byteLength;
		}
		pending.length = 0;
	}

	const mtime = clampZipDate(timestampMs);
	try {
		for (const member of orderedMembers) {
			signal.throwIfAborted();
			const memberPath = resolveSafeMemberPath(directory, member.name);
			const compressor = new ZipDeflate(member.name, { level: 3 });
			compressor.mtime = mtime;
			zip.add(compressor);
			const file = await openPrivateFileHandle(memberPath, fsConstants.O_RDONLY, directory);
			if (!file) {
				throw new DiagnosticBundleError({
					code: "integrity_failed",
					message: `Staged bundle member disappeared before archiving: ${member.name}`,
				});
			}
			try {
				const stat = await file.stat();
				if (stat.nlink !== 1 || stat.size !== member.bytes) {
					throw new DiagnosticBundleError({
						code: "integrity_failed",
						message: `Staged bundle file changed before archiving: ${member.name}`,
					});
				}
				const hasher = member.sha256 !== undefined ? createSha256() : undefined;
				let offset = 0;
				while (offset < member.bytes) {
					signal.throwIfAborted();
					const { bytesRead } = await file.read(
						buffer,
						0,
						Math.min(buffer.length, member.bytes - offset),
						offset,
					);
					if (!bytesRead) {
						throw new DiagnosticBundleError({
							code: "integrity_failed",
							message: `Staged bundle file ended early: ${member.name}`,
						});
					}
					offset += bytesRead;
					const slice = buffer.subarray(0, bytesRead);
					hasher?.update(slice);
					compressor.push(slice, offset === member.bytes);
					await flushPending();
				}
				if (member.bytes === 0) {
					compressor.push(new Uint8Array(0), true);
					await flushPending();
				}
				if (hasher !== undefined && member.sha256 !== undefined) {
					const actualHash = hexEncode(hasher.digest());
					if (actualHash !== member.sha256) {
						throw new DiagnosticBundleError({
							code: "integrity_failed",
							message: `Staged bundle member hash changed before archiving: ${member.name}`,
						});
					}
				}
			} finally {
				await file.close();
			}
		}
		zip.end();
		await flushPending();
		await output.sync();
		return written;
	} finally {
		zip.terminate();
		await output.close();
	}
}

export function assembleRedactedBundleBytes(input: {
	readonly id: RequestId;
	readonly createdAtMs: number;
	readonly sinceMs: number;
	readonly thread?: ThreadId;
	readonly optIns?: { readonly transcript: boolean; readonly minidumps: boolean };
	readonly members: Readonly<Record<string, Uint8Array | string>>;
	readonly partial?: readonly string[];
	readonly unavailable?: readonly string[];
	readonly maxArchiveBytes?: number;
	readonly redactor?: RedactorService;
	readonly workspace?: string;
	readonly ownerPatterns?: readonly RegExp[];
	readonly extraDiagnosticKeys?: readonly string[];
}): { readonly zipBytes: Uint8Array; readonly manifest: BundleManifest } {
	if (
		!Number.isFinite(input.createdAtMs) ||
		input.createdAtMs < 0 ||
		input.createdAtMs > MAX_JS_DATE_MS ||
		!Number.isFinite(input.sinceMs) ||
		input.sinceMs < 0 ||
		input.sinceMs > MAX_JS_DATE_MS
	) {
		throw new DiagnosticBundleError({
			code: "invalid_range",
			message: "Invalid bundle timestamp",
		});
	}
	const encoder = new TextEncoder();
	const decoder = new TextDecoder();
	const redactor = input.redactor ?? createRedactor();
	const scrubber = createBundleScrubber(redactor, {
		...(input.workspace !== undefined ? { workspace: input.workspace } : {}),
		...(input.ownerPatterns !== undefined ? { ownerPatterns: input.ownerPatterns } : {}),
		...(input.extraDiagnosticKeys !== undefined
			? { extraDiagnosticKeys: input.extraDiagnosticKeys }
			: {}),
	});

	const scrubMemberText = (name: string, text: string): string => {
		if (name.endsWith(".json")) {
			try {
				const parsed = JSON.parse(text) as RedactionValue;
				const scrubbed = scrubber.scrubValue(parsed);
				return scopeForeignThreadIds(`${JSON.stringify(scrubbed, null, 2)}\n`, input.thread);
			} catch {
				return scopeForeignThreadIds(scrubber.scrubText(text), input.thread);
			}
		}
		if (name.endsWith(".jsonl")) {
			const outLines: string[] = [];
			for (const line of text.split("\n")) {
				if (line.length === 0) continue;
				try {
					const parsed = JSON.parse(line) as RedactionValue;
					outLines.push(JSON.stringify(scrubber.scrubValue(parsed)));
				} catch {
					outLines.push(scrubber.scrubText(line));
				}
			}
			const joined = outLines.length > 0 ? `${outLines.join("\n")}\n` : "";
			return scopeForeignThreadIds(joined, input.thread);
		}
		return scopeForeignThreadIds(scrubber.scrubText(text), input.thread);
	};

	const memberNames = Object.keys(input.members).sort(compareMemberNames);
	const manifestMembers: BundleMemberEntry[] = [];
	const zippable: Zippable = {};
	const mtime = clampZipDate(input.createdAtMs);

	for (const name of memberNames) {
		if (name === BUNDLE_MANIFEST_NAME) continue;
		assertSafeBundleMemberName(name);
		const raw = input.members[name];
		if (raw === undefined) continue;
		let bytes: Uint8Array;
		if (name.startsWith("minidumps/")) {
			bytes = typeof raw === "string" ? encoder.encode(raw) : raw;
		} else {
			const text = typeof raw === "string" ? raw : decoder.decode(raw);
			bytes = encoder.encode(scrubMemberText(name, text));
		}
		manifestMembers.push({
			name,
			bytes: bytes.byteLength,
			sha256: hexEncode(sha256(bytes)),
		});
		zippable[name] = [bytes, { level: 3, mtime }];
	}

	const manifest: BundleManifest = {
		schemaVersion: 1,
		id: input.id,
		createdAt: new Date(input.createdAtMs).toISOString(),
		since: new Date(input.sinceMs).toISOString(),
		...(input.thread !== undefined ? { thread: input.thread } : {}),
		optIns: input.optIns ?? { transcript: false, minidumps: false },
		members: manifestMembers,
		partial: [...(input.partial ?? [])].sort(compareMemberNames),
		unavailable: [...(input.unavailable ?? [])].sort(compareMemberNames),
	};
	const manifestBytes = encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`);
	const orderedZippable: Zippable = {};
	const allNames = [
		...memberNames.filter((n) => n !== BUNDLE_MANIFEST_NAME),
		BUNDLE_MANIFEST_NAME,
	].sort(compareMemberNames);
	for (const name of allNames) {
		if (name === BUNDLE_MANIFEST_NAME) {
			orderedZippable[name] = [manifestBytes, { level: 3, mtime }];
		} else {
			const entry = zippable[name];
			if (entry !== undefined) orderedZippable[name] = entry;
		}
	}

	const zipBytes = zipSync(orderedZippable, { level: 3, mtime });
	const cap = input.maxArchiveBytes ?? BUNDLE_DEFAULT_MAX_ARCHIVE_BYTES;
	if (zipBytes.byteLength > cap) {
		throw new DiagnosticBundleError({
			code: "size_limit_exceeded",
			message: `Diagnostic archive (${zipBytes.byteLength} bytes) exceeds cap of ${cap} bytes`,
		});
	}
	return { zipBytes, manifest };
}

const CRC32_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let j = 0; j < 8; j++) {
			c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[i] = c >>> 0;
	}
	return table;
})();

function computeCrc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (let i = 0; i < bytes.byteLength; i++) {
		crc = (CRC32_TABLE[(crc ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

interface ParsedZipEntry {
	readonly name: string;
	readonly flags: number;
	readonly method: number;
	readonly crc32: number;
	readonly compressedSize: number;
	readonly uncompressedSize: number;
	readonly localHeaderOffset: number;
	dataStart: number;
	dataEnd: number;
}

function parseCentralDirectoryStrict(
	zipBytes: Uint8Array,
	maxUncompressedBytes: number,
	maxMemberCount: number,
): {
	readonly entries: readonly ParsedZipEntry[];
	readonly errors: string[];
} {
	const errors: string[] = [];
	const reject = (message: string) => ({ entries: [], errors: [...errors, message] });
	if (zipBytes.byteLength < 22) {
		return reject("Archive is missing a valid ZIP End-of-Central-Directory record");
	}
	const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
	const minPos = Math.max(0, zipBytes.byteLength - 65_557);
	let eocdOffset = -1;
	for (let pos = zipBytes.byteLength - 22; pos >= minPos; pos--) {
		if (view.getUint32(pos, true) !== 0x06054b50) continue;
		if (pos + 22 + view.getUint16(pos + 20, true) !== zipBytes.byteLength) continue;
		if (
			view.getUint16(pos + 4, true) === 0 &&
			view.getUint16(pos + 6, true) === 0 &&
			view.getUint16(pos + 8, true) === view.getUint16(pos + 10, true) &&
			view.getUint32(pos + 16, true) + view.getUint32(pos + 12, true) === pos
		) {
			eocdOffset = pos;
			break;
		}
	}
	if (eocdOffset < 0) {
		return reject("Archive is missing a valid ZIP End-of-Central-Directory record");
	}
	const totalEntries = view.getUint16(eocdOffset + 10, true);
	const cdSize = view.getUint32(eocdOffset + 12, true);
	const cdOffset = view.getUint32(eocdOffset + 16, true);
	if (totalEntries > maxMemberCount) {
		return reject(`Archive declares ${totalEntries} entries, exceeding cap of ${maxMemberCount}`);
	}

	const decoder = new TextDecoder();
	const seen = new Set<string>();
	const seenLower = new Set<string>();
	const entries: ParsedZipEntry[] = [];
	let declaredTotal = 0;
	let cursor = cdOffset;
	const cdEnd = cdOffset + cdSize;
	for (let i = 0; i < totalEntries; i++) {
		if (cursor + 46 > cdEnd || view.getUint32(cursor, true) !== 0x02014b50) {
			return reject("Corrupt or truncated ZIP central directory header");
		}
		const flags = view.getUint16(cursor + 8, true);
		const method = view.getUint16(cursor + 10, true);
		const crc32 = view.getUint32(cursor + 16, true);
		const compressedSize = view.getUint32(cursor + 20, true);
		const uncompressedSize = view.getUint32(cursor + 24, true);
		const nameLen = view.getUint16(cursor + 28, true);
		const extraLen = view.getUint16(cursor + 30, true);
		const commentLen = view.getUint16(cursor + 32, true);
		const localHeaderOffset = view.getUint32(cursor + 42, true);
		if (cursor + 46 + nameLen + extraLen + commentLen > cdEnd) {
			return reject("Truncated ZIP central directory entry");
		}
		if (extraLen !== 0) {
			return reject(`ZIP central directory extra fields are not permitted (${extraLen} bytes)`);
		}
		if ((flags & 1) !== 0) return reject("Encrypted ZIP entries are not permitted");
		if (method !== 0 && method !== 8) return reject(`Unsupported ZIP compression method ${method}`);
		if (
			compressedSize === 0xffffffff ||
			uncompressedSize === 0xffffffff ||
			localHeaderOffset === 0xffffffff
		) {
			return reject("ZIP64 sentinel fields are not permitted in diagnostic bundles");
		}
		const rawName = zipBytes.subarray(cursor + 46, cursor + 46 + nameLen);
		const name = decoder.decode(rawName);
		if (rawName.some((code) => code < 0x20 || code > 0x7e)) {
			errors.push(`Non-ASCII archive member path is not permitted: ${JSON.stringify(name)}`);
		}
		if (!isSafeBundleMemberName(name)) {
			errors.push(`Unsafe archive member path: ${JSON.stringify(name)}`);
		}
		const lowerName = name.toLowerCase();
		if (seen.has(name)) {
			errors.push(`Duplicate archive member in central directory: ${name}`);
		} else if (seenLower.has(lowerName)) {
			errors.push(`Case-colliding archive member in central directory: ${name}`);
		}
		seen.add(name);
		seenLower.add(lowerName);
		declaredTotal += uncompressedSize;
		if (declaredTotal > maxUncompressedBytes) {
			return reject(
				`Archive declared uncompressed size exceeds cap of ${maxUncompressedBytes} bytes`,
			);
		}
		entries.push({
			name,
			flags,
			method,
			crc32,
			compressedSize,
			uncompressedSize,
			localHeaderOffset,
			dataStart: 0,
			dataEnd: 0,
		});
		cursor += 46 + nameLen + extraLen + commentLen;
	}
	if (cursor !== cdEnd) {
		return reject("Trailing unparsed bytes found in ZIP central directory");
	}

	// invariant(01-effect-v4-core-layers-protocol-store §RedactorLive): validate every Central Directory entry against its Local File Header with contiguous zero-gap/zero-overlap/zero-prefix byte ranges and zero extra fields so spoofed headers, 0x7075 Unicode-path extra fields, extra unreferenced local entries, or hidden data are impossible while arbitrary binary payloads (including ZIP signatures inside minidumps) remain valid.
	const physicalOrder = [...entries].sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
	let expectedOffset = 0;
	for (const entry of physicalOrder) {
		const lh = entry.localHeaderOffset;
		if (lh < expectedOffset) {
			return reject(`Overlapping ZIP local entry detected for ${entry.name}`);
		}
		if (lh > expectedOffset) {
			return reject(
				`Unexpected gap or unreferenced local data before ${entry.name} (expected offset ${expectedOffset}, got ${lh})`,
			);
		}
		if (lh + 30 > cdOffset || view.getUint32(lh, true) !== 0x04034b50) {
			return reject(`Invalid ZIP local file header for ${entry.name}`);
		}
		const localFlags = view.getUint16(lh + 6, true);
		const localNameLen = view.getUint16(lh + 26, true);
		const localExtraLen = view.getUint16(lh + 28, true);
		if (localExtraLen !== 0) {
			return reject(
				`ZIP local header extra fields are not permitted for ${entry.name} (${localExtraLen} bytes)`,
			);
		}
		const dataStart = lh + 30 + localNameLen;
		const dataEnd = dataStart + entry.compressedSize;
		if (dataEnd > cdOffset) {
			return reject(`ZIP entry ${entry.name} compressed payload extends into central directory`);
		}
		const localName = decoder.decode(zipBytes.subarray(lh + 30, dataStart));
		if (localName !== entry.name) {
			return reject(
				`ZIP local header name mismatch: central directory has ${JSON.stringify(entry.name)}, local header has ${JSON.stringify(localName)}`,
			);
		}
		if (view.getUint16(lh + 8, true) !== entry.method) {
			return reject(`ZIP local header compression method mismatch for ${entry.name}`);
		}
		const hasDataDescriptor = (entry.flags & 0x0008) !== 0;
		if (((localFlags & 0x0008) !== 0) !== hasDataDescriptor) {
			return reject(`ZIP data descriptor flag mismatch for ${entry.name}`);
		}
		let sizes = lh + 14;
		expectedOffset = dataEnd;
		if (hasDataDescriptor) {
			const signed = dataEnd + 16 <= cdOffset && view.getUint32(dataEnd, true) === 0x08074b50;
			sizes = signed ? dataEnd + 4 : dataEnd;
			expectedOffset = sizes + 12;
			if (expectedOffset > cdOffset) {
				return reject(`Truncated ZIP data descriptor for ${entry.name}`);
			}
		}
		if (
			view.getUint32(sizes, true) !== entry.crc32 ||
			view.getUint32(sizes + 4, true) !== entry.compressedSize ||
			view.getUint32(sizes + 8, true) !== entry.uncompressedSize
		) {
			return reject(
				hasDataDescriptor
					? `ZIP data descriptor disagrees with central directory for ${entry.name}`
					: `ZIP local header metadata disagrees with central directory for ${entry.name}`,
			);
		}
		entry.dataStart = dataStart;
		entry.dataEnd = dataEnd;
	}
	if (expectedOffset !== cdOffset) {
		return reject(
			`Unexpected trailing data or unreferenced local entry before central directory (expected ${expectedOffset}, got ${cdOffset})`,
		);
	}
	return { entries, errors };
}

function inflateBoundedEntry(
	compressed: Uint8Array,
	entry: ParsedZipEntry,
	remainingBudget: number,
): { readonly bytes?: Uint8Array; readonly error?: string } {
	if (entry.method === 0) {
		if (compressed.byteLength !== entry.uncompressedSize) {
			return { error: `Stored entry ${entry.name} size disagrees with central directory` };
		}
		if (compressed.byteLength > remainingBudget) {
			return { error: `Archive exceeds maximum uncompressed size budget` };
		}
		return { bytes: Uint8Array.from(compressed) };
	}
	const chunks: Uint8Array[] = [];
	let produced = 0;
	let overflowError: string | undefined;
	const inflater = new Inflate();
	inflater.ondata = (chunk) => {
		if (overflowError !== undefined) return;
		produced += chunk.byteLength;
		if (produced > remainingBudget || produced > entry.uncompressedSize) {
			overflowError = `Archive exceeds maximum uncompressed size budget`;
			return;
		}
		if (chunk.byteLength > 0) {
			chunks.push(Uint8Array.from(chunk));
		}
	};
	try {
		const sliceSize = remainingBudget <= 4 * MIB ? 1024 : 4096;
		if (compressed.byteLength === 0) {
			inflater.push(compressed, true);
		} else {
			for (
				let offset = 0;
				offset < compressed.byteLength && overflowError === undefined;
				offset += sliceSize
			) {
				const end = Math.min(offset + sliceSize, compressed.byteLength);
				inflater.push(compressed.subarray(offset, end), end === compressed.byteLength);
			}
		}
	} catch (error) {
		return {
			error: `Failed to inflate archive member ${entry.name}: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	if (overflowError !== undefined) {
		return { error: overflowError };
	}
	if (produced !== entry.uncompressedSize) {
		return {
			error: `Inflated size mismatch for ${entry.name}: expected ${entry.uncompressedSize}, got ${produced}`,
		};
	}
	const combined = new Uint8Array(produced);
	let offset = 0;
	for (const chunk of chunks) {
		combined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { bytes: combined };
}

export function verifyBundleArchive(
	zipBytes: Uint8Array,
	options?: {
		readonly maxUncompressedBytes?: number;
		readonly maxMemberCount?: number;
	},
): {
	readonly ok: boolean;
	readonly manifest?: BundleManifest;
	readonly memberOrder: readonly string[];
	readonly errors: readonly string[];
} {
	const maxUncompressedBytes =
		options?.maxUncompressedBytes ?? BUNDLE_DEFAULT_MAX_UNCOMPRESSED_BYTES;
	const maxMemberCount = options?.maxMemberCount ?? 4096;

	const parsed = parseCentralDirectoryStrict(zipBytes, maxUncompressedBytes, maxMemberCount);
	const memberOrder = parsed.entries.map((entry) => entry.name);
	if (parsed.errors.length > 0) {
		return {
			ok: false,
			memberOrder,
			errors: parsed.errors,
		};
	}

	const errors: string[] = [];
	const extracted = new Map<string, Uint8Array>();
	let totalDecompressed = 0;

	// invariant(01-effect-v4-core-layers-protocol-store §RedactorLive): decompress strictly from Central Directory byte ranges with bounded inflation and CRC-32 checks so extractor behavior is exact and zip bombs abort immediately.
	for (const entry of parsed.entries) {
		const remaining = maxUncompressedBytes - totalDecompressed;
		const inflated = inflateBoundedEntry(
			zipBytes.subarray(entry.dataStart, entry.dataEnd),
			entry,
			remaining,
		);
		if (inflated.error !== undefined || !inflated.bytes) {
			return {
				ok: false,
				memberOrder,
				errors: [...errors, inflated.error ?? `Failed to inflate ${entry.name}`],
			};
		}
		if (computeCrc32(inflated.bytes) !== entry.crc32) {
			return {
				ok: false,
				memberOrder,
				errors: [...errors, `CRC-32 mismatch for archive member ${entry.name}`],
			};
		}
		totalDecompressed += inflated.bytes.byteLength;
		extracted.set(entry.name, inflated.bytes);
	}

	const manifestRaw = extracted.get(BUNDLE_MANIFEST_NAME);
	if (!manifestRaw) {
		return {
			ok: false,
			memberOrder,
			errors: [...errors, "Archive is missing manifest.json"],
		};
	}
	let manifestJson: unknown;
	try {
		manifestJson = JSON.parse(new TextDecoder().decode(manifestRaw));
	} catch {
		return {
			ok: false,
			memberOrder,
			errors: [...errors, "manifest.json is not valid JSON"],
		};
	}
	const decodedManifest = decodeBundleManifestOption(manifestJson);
	if (Option.isNone(decodedManifest)) {
		return {
			ok: false,
			memberOrder,
			errors: [...errors, "manifest.json failed strict schema validation"],
		};
	}
	const manifest: BundleManifest = decodedManifest.value;

	const sortedOrder = [...memberOrder].sort(compareMemberNames);
	for (let i = 0; i < memberOrder.length; i++) {
		if (memberOrder[i] !== sortedOrder[i]) {
			errors.push("Archive members are not in deterministic lexicographical order");
			break;
		}
	}

	const declared = new Set<string>();
	for (const entry of manifest.members) {
		if (!isSafeBundleMemberName(entry.name)) {
			errors.push(`Unsafe member path declared in manifest: ${JSON.stringify(entry.name)}`);
			continue;
		}
		if (entry.name === BUNDLE_MANIFEST_NAME) {
			errors.push("manifest.json must not declare itself in members");
			continue;
		}
		if (declared.has(entry.name)) {
			errors.push(`Duplicate member entry declared in manifest: ${entry.name}`);
			continue;
		}
		declared.add(entry.name);
		const data = extracted.get(entry.name);
		if (!data) {
			errors.push(`Missing archive member declared in manifest: ${entry.name}`);
			continue;
		}
		if (data.byteLength !== entry.bytes) {
			errors.push(
				`Member size mismatch for ${entry.name}: expected ${entry.bytes}, got ${data.byteLength}`,
			);
		}
		const actualHash = hexEncode(sha256(data));
		if (actualHash !== entry.sha256) {
			errors.push(
				`Member SHA-256 mismatch for ${entry.name}: expected ${entry.sha256}, got ${actualHash}`,
			);
		}
	}
	for (const name of memberOrder) {
		if (name !== BUNDLE_MANIFEST_NAME && !declared.has(name)) {
			errors.push(`Undeclared archive member present: ${name}`);
		}
		if (name === "thread/transcript.jsonl" && manifest.optIns.transcript !== true) {
			errors.push("Archive contains thread/transcript.jsonl without transcript opt-in");
		}
		if (name.startsWith("minidumps/") && manifest.optIns.minidumps !== true) {
			errors.push(`Archive contains ${name} without minidumps opt-in`);
		}
	}
	return {
		ok: errors.length === 0,
		manifest,
		memberOrder,
		errors,
	};
}

export function readBundleChunk(
	home: string,
	id: string,
	offset: number,
): Effect.Effect<BundleChunk, DiagnosticBundleError> {
	return Effect.tryPromise({
		try: async () => {
			if (!Number.isSafeInteger(offset) || offset < 0) {
				throw new DiagnosticBundleError({
					code: "invalid_range",
					message: "Invalid bundle offset",
				});
			}
			const parsedId = decodeRequestId(id);
			const resolvedHome = resolve(home);
			const root = join(resolvedHome, "diagnostics");
			const directory = join(root, parsedId);
			for (const parent of [resolvedHome, root, directory]) {
				assertPrivateDirectorySync(parent);
			}
			const file = await openPrivateFileHandle(
				join(directory, BUNDLE_ARCHIVE_NAME),
				fsConstants.O_RDONLY,
			);
			if (!file) {
				throw new DiagnosticBundleError({
					code: "not_found",
					message: `Diagnostic bundle ${parsedId} was not found`,
				});
			}
			try {
				const { size } = await file.stat();
				if (offset > size) {
					throw new DiagnosticBundleError({
						code: "invalid_range",
						message: "Bundle offset exceeds its size",
					});
				}
				const bytes = new Uint8Array(Math.min(BUNDLE_CHUNK_BYTES, size - offset));
				let consumed = 0;
				while (consumed < bytes.length) {
					const { bytesRead } = await file.read(
						bytes,
						consumed,
						bytes.length - consumed,
						offset + consumed,
					);
					if (!bytesRead) {
						throw new DiagnosticBundleError({
							code: "integrity_failed",
							message: "Bundle ended during transfer",
						});
					}
					consumed += bytesRead;
				}
				return { bytes, offset, total: size };
			} finally {
				await file.close();
			}
		},
		catch: (error) => toBundleError(error),
	});
}

function safeSettings(settings: Record<string, unknown>): {
	readonly safe: Record<string, unknown>;
	readonly omitted: number;
} {
	const decodeSetter = Schema.decodeUnknownOption(
		sspMethodTable["host.settings.set"].params as Schema.Decoder<unknown, never>,
	);
	const decodeReader = Schema.decodeUnknownOption(
		sspMethodTable["host.settings.get"].result as Schema.Decoder<unknown, never>,
	);
	const safe: Record<string, unknown> = {};
	let omitted = 0;
	for (const [key, value] of Object.entries(settings)) {
		const field = { settings: { [key]: value } };
		const decode =
			key === "daemonFrameBytes" || key === "runnerFrameBytes" ? decodeReader : decodeSetter;
		if (Option.isNone(decode(field))) {
			omitted += 1;
			continue;
		}
		safe[key] = Array.isArray(value)
			? value.map(() => "[REDACTED]")
			: typeof value === "string"
				? "[REDACTED]"
				: value;
	}
	return { safe, omitted };
}

function summarizeAuditRecords(
	records: readonly { readonly kind: string; readonly outcome?: string | undefined }[],
): Pick<BundleAuditSummary, "sampledRecords" | "byKind" | "byOutcome"> {
	const byKind: Record<string, number> = {};
	const byOutcome: Record<string, number> = {};
	for (const record of records) {
		byKind[record.kind] = (byKind[record.kind] ?? 0) + 1;
		if (record.outcome) byOutcome[record.outcome] = (byOutcome[record.outcome] ?? 0) + 1;
	}
	return { sampledRecords: records.length, byKind, byOutcome };
}

export function makeDiagnosticBundle(
	ports: DiagnosticBundlePorts,
): Effect.Effect<DiagnosticBundleService, never, Redactor> {
	return Effect.gen(function* () {
		const redactor = yield* Redactor;
		const clock = yield* Clock.Clock;
		const timingOpt = yield* Effect.serviceOption(Timing);
		const nowMs = Option.isSome(timingOpt)
			? timingOpt.value.wallMs
			: () => clock.currentTimeMillisUnsafe();

		const scrubber = createBundleScrubber(redactor, ports);

		const create = (
			selection: BundleSelection = {},
		): Effect.Effect<StagedBundleResult, DiagnosticBundleError> =>
			Effect.gen(function* () {
				const now = nowMs();
				const since = selection.since ?? now - BUNDLE_DEFAULT_WINDOW_MS;
				if (
					!Number.isFinite(now) ||
					now < 0 ||
					now > MAX_JS_DATE_MS ||
					!Number.isFinite(since) ||
					since < 0 ||
					since > now
				) {
					return yield* new DiagnosticBundleError({
						code: "invalid_range",
						message: "Invalid bundle time range",
					});
				}

				const maxArchiveBytes = ports.maxArchiveBytes ?? BUNDLE_DEFAULT_MAX_ARCHIVE_BYTES;
				if (!Number.isFinite(maxArchiveBytes) || maxArchiveBytes <= 0) {
					return yield* new DiagnosticBundleError({
						code: "invalid_selection",
						message: "Invalid maximum archive byte limit",
					});
				}
				const maxUncompressedBytes =
					ports.maxUncompressedBytes ??
					Math.min(
						BUNDLE_DEFAULT_MAX_UNCOMPRESSED_BYTES,
						Math.max(maxArchiveBytes * 4, 256 * 1024),
					);

				const { id, thread } = yield* Effect.try({
					try: () => ({
						id: decodeRequestId(ports.requestId()),
						thread: selection.thread !== undefined ? decodeThreadId(selection.thread) : undefined,
					}),
					catch: (error) => toBundleError(error, "invalid_selection"),
				});
				if (selection.transcript !== undefined && selection.transcript.thread !== thread) {
					return yield* new DiagnosticBundleError({
						code: "consent_mismatch",
						message: "Transcript consent must match the selected thread",
					});
				}

				const resolvedHome = resolve(ports.home);
				const stageRoot = join(resolvedHome, "diagnostics");
				const directory = join(stageRoot, id);
				const temporary = yield* Effect.try({
					try: () => {
						assertPrivateDirectorySync(resolvedHome);
						ensurePrivateDirectorySync(stageRoot, { stopAt: resolvedHome });
						return mkdtempSync(join(stageRoot, ".staging-"));
					},
					catch: (error) => toBundleError(error),
				});
				let published = false;
				let disposed = false;

				const assertLive = (): void => {
					if (disposed) {
						throw new DiagnosticBundleError({
							code: "storage_failed",
							message: "Diagnostic bundle staging was disposed",
						});
					}
				};

				const stagedFiles: BundleMemberEntry[] = [];
				let stagedBytesTotal = 0;
				const partial = new Set<string>();
				const unavailable = new Set<string>();
				const logBudget = { input: 6 * MIB, output: 4 * MIB };
				const ringBudget = { input: MIB, output: MIB };
				const crashBudget = { input: 3 * MIB, output: 2 * MIB };
				const traceBudget = { input: 0, output: 2 * MIB };
				const metricBudget = { input: 0, output: MIB };

				const scopeThreadIds = (value: string): string => scopeForeignThreadIds(value, thread);

				const chargeStagedBytes = (delta: number): void => {
					stagedBytesTotal += delta;
					if (stagedBytesTotal > maxUncompressedBytes) {
						throw new DiagnosticBundleError({
							code: "size_limit_exceeded",
							message: `Staged diagnostic content exceeds maximum uncompressed budget of ${maxUncompressedBytes} bytes`,
						});
					}
				};

				const encodeLine = (value: unknown): string => {
					const json = JSON.parse(JSON.stringify(value)) as RedactionValue;
					return `${JSON.stringify(scrubber.scrubValue(json))}\n`;
				};

				const saveTextMember = (name: string, text: string): void => {
					assertLive();
					const file = resolveSafeMemberPath(temporary, name);
					const bytes = Buffer.from(name === BUNDLE_MANIFEST_NAME ? text : scopeThreadIds(text));
					chargeStagedBytes(bytes.byteLength);
					ensurePrivateDirectorySync(dirname(file), { recursive: true, stopAt: temporary });
					atomicPublishSync(file, bytes, temporary);
					stagedFiles.push({ name, bytes: bytes.byteLength, sha256: hexEncode(sha256(bytes)) });
				};

				const saveTextMemberEffect = (
					name: string,
					buildText: () => string,
				): Effect.Effect<void, DiagnosticBundleError> =>
					Effect.try({
						try: () => saveTextMember(name, buildText()),
						catch: (error) => toBundleError(error),
					});

				const appendBudgetedLine = (
					name: string,
					lines: string[],
					value: unknown,
					budget: { input: number; output: number },
				): boolean => {
					const text = scopeThreadIds(encodeLine(value));
					const size = Buffer.byteLength(text, "utf8");
					if (size > budget.output) {
						partial.add(name);
						return false;
					}
					budget.output -= size;
					lines.push(text);
					return true;
				};

				const saveBudgetedLines = (
					name: string,
					rows: readonly unknown[],
					budget: { input: number; output: number },
				): Effect.Effect<void, DiagnosticBundleError> =>
					saveTextMemberEffect(name, () => {
						const lines: string[] = [];
						for (const row of rows) {
							if (!appendBudgetedLine(name, lines, row, budget)) break;
						}
						if (rows.length === 500) partial.add(name);
						return lines.join("");
					});

				const stage = <A>(
					work: (signal: AbortSignal) => Promise<A>,
				): Effect.Effect<A, DiagnosticBundleError> =>
					Effect.tryPromise({
						try: (signal) => work(signal),
						catch: (error) => toBundleError(error),
					});

				const saveStreamMember = async <A>(
					name: string,
					items: AsyncIterable<A>,
					encode: (item: A) => Uint8Array,
					signal: AbortSignal,
				): Promise<void> => {
					assertLive();
					const target = resolveSafeMemberPath(temporary, name);
					ensurePrivateDirectorySync(dirname(target), { recursive: true, stopAt: temporary });
					const out = await openPrivateFileHandle(
						target,
						fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
						temporary,
					);
					if (!out) {
						throw new DiagnosticBundleError({
							code: "storage_failed",
							message: `Failed to stage stream member ${name}`,
						});
					}
					const hasher = createSha256();
					let bytes = 0;
					const iterator = items[Symbol.asyncIterator]();
					try {
						for (;;) {
							const next = await iterator.next();
							assertLive();
							if (next.done) break;
							const chunk = encode(next.value);
							chargeStagedBytes(chunk.byteLength);
							await out.writeFile(chunk, { signal });
							hasher.update(chunk);
							bytes += chunk.byteLength;
						}
						assertLive();
						await out.sync();
					} finally {
						// invariant(01-effect-v4-core-layers-protocol-store §RedactorLive): on interruption or disposal fire iterator.return() without awaiting it so a hung async generator cannot stall bundle cancellation or staging cleanup.
						const closing = Promise.resolve(iterator.return?.()).catch(() => undefined);
						if (!signal.aborted && !disposed) await closing;
						await out.close();
					}
					stagedFiles.push({ name, bytes, sha256: hexEncode(hasher.digest()) });
				};

				const collectLogs = async (
					signal: AbortSignal,
					dir: string,
					source: string,
					runner?: ThreadId,
				): Promise<void> => {
					const name = `logs/${runner ?? source}.jsonl`;
					const lines: string[] = [];
					for (const file of await diagnosticLogFiles(dir, source, signal)) {
						if (!logBudget.input || !logBudget.output) {
							partial.add(name);
							break;
						}
						const data = await readBundleInput(dir, file.name, logBudget.input, true, signal);
						if (!data) continue;
						logBudget.input -= data.bytes;
						const complete = data.text.lastIndexOf("\n") + 1;
						if (data.partial || complete < data.text.length) partial.add(name);
						const part: string[] = [];
						const rows = logRows(
							data.text.slice(0, complete),
							source,
							since,
							now,
							redactor,
							runner,
							() => partial.add(name),
						);
						for (const row of rows) {
							if (!appendBudgetedLine(name, part, row, logBudget)) break;
						}
						lines.unshift(part.join(""));
					}
					if (lines.length > 0) saveTextMember(name, lines.join(""));
				};

				const collectRing = (ring: Uint8Array | undefined, source: string, runner?: ThreadId) => {
					const name = `logs/${runner ?? source}-ring.jsonl`;
					if (!ringBudget.input || !ringBudget.output) {
						partial.add(name);
						return;
					}
					if (!ring) {
						unavailable.add(name);
						return;
					}
					const bytes = ring.subarray(Math.max(0, ring.length - ringBudget.input));
					ringBudget.input -= bytes.length;
					let start = 0;
					if (bytes.length < ring.length) {
						partial.add(name);
						const boundary = bytes.indexOf(10);
						start = boundary < 0 ? bytes.length : boundary + 1;
					}
					const lines: string[] = [];
					const text = new TextDecoder().decode(bytes.subarray(start));
					for (const row of logRows(text, source, since, now, redactor, runner, () =>
						partial.add(name),
					)) {
						if (!appendBudgetedLine(name, lines, row, ringBudget)) break;
					}
					saveTextMember(name, lines.join(""));
				};

				const collectCrashes = async (signal: AbortSignal): Promise<void> => {
					const crashDir = join(resolvedHome, "crashes");
					const entries = await recentCrashFiles(
						crashDir,
						since,
						now,
						Number.POSITIVE_INFINITY,
						signal,
					);
					for (const entry of entries) {
						const name = `crashes/${entry.id}`;
						if (!crashBudget.input || !crashBudget.output) {
							partial.add("crashes");
							break;
						}
						const data = await readBundleInput(
							crashDir,
							entry.id,
							crashBudget.input,
							false,
							signal,
						);
						if (!data) continue;
						crashBudget.input -= data.bytes;
						let row: Record<string, RedactionValue> | undefined | null = null;
						try {
							if (!data.partial) row = crashRow(data.text, since, now, redactor, thread);
						} catch {
							row = null;
						}
						if (row === null) {
							partial.add(name);
							continue;
						}
						const result: string[] = [];
						if (row && appendBudgetedLine(name, result, row, crashBudget)) {
							saveTextMember(name, result.join(""));
						}
					}
				};

				const collectFiles = async (signal: AbortSignal): Promise<void> => {
					const threads: ThreadId[] = thread
						? [thread]
						: ports.threads
							? [...new Set(await ports.threads(signal))].map((item) => decodeThreadId(item))
							: [];
					for (const source of ["daemon", "broker", "service"]) {
						await collectLogs(signal, join(resolvedHome, "logs"), source);
					}
					collectRing(await ports.daemonRing?.(signal), "daemon");

					const threadRoot = join(resolvedHome, "threads");
					let threadRootAvailable = threads.length > 0;
					if (threadRootAvailable) {
						try {
							assertPrivateDirectorySync(threadRoot);
						} catch (error) {
							if (!isMissing(error)) throw error;
							threadRootAvailable = false;
						}
					}
					for (const threadId of threads) {
						if (threadRootAvailable) {
							await collectLogs(signal, join(threadRoot, threadId), "runner", threadId);
						} else {
							unavailable.add(`logs/${threadId}.jsonl`);
						}
						collectRing(await ports.runnerRing?.(threadId, signal), "runner", threadId);
					}
					await collectCrashes(signal);
				};

				const collectObservability = Effect.gen(function* () {
					if (!ports.observability) {
						unavailable.add("traces.jsonl");
						unavailable.add("metrics.jsonl");
						return;
					}
					const spans = yield* Effect.result(
						ports.observability.querySpans({
							fromMs: since,
							toMs: now,
							...(thread !== undefined ? { threadId: thread } : {}),
							limit: 500,
						}),
					);
					if (spans._tag === "Success") {
						yield* saveBudgetedLines("traces.jsonl", spans.success, traceBudget);
					} else {
						unavailable.add("traces.jsonl");
					}
					const metrics = yield* Effect.result(
						ports.observability.queryMetrics({ fromMs: since, toMs: now, limit: 500 }),
					);
					if (metrics._tag === "Success") {
						yield* saveBudgetedLines("metrics.jsonl", metrics.success, metricBudget);
					} else {
						unavailable.add("metrics.jsonl");
					}
				});

				const collectThreadMeta = Effect.gen(function* () {
					const load = ports.threadMeta;
					if (!thread) return;
					const meta = load ? yield* stage((signal) => load(thread, signal)) : undefined;
					if (!meta) {
						unavailable.add("thread/meta.json");
						return;
					}
					if (meta.thread !== thread) {
						return yield* new DiagnosticBundleError({
							code: "consent_mismatch",
							message: "Received metadata for a different thread",
						});
					}
					yield* saveTextMemberEffect("thread/meta.json", () => encodeLine(meta));
					if (meta.partial.length > 0) partial.add("thread/meta.json");
				});

				const collectConfiguration = Effect.gen(function* () {
					const load = ports.configuration;
					if (!load) {
						unavailable.add("config.json");
						return;
					}
					const snapshot = yield* stage((signal) => load(signal));
					if (
						!snapshot ||
						typeof snapshot !== "object" ||
						!snapshot.settings ||
						typeof snapshot.settings !== "object" ||
						Array.isArray(snapshot.settings)
					) {
						return yield* new DiagnosticBundleError({
							code: "storage_failed",
							message: "Invalid configuration snapshot returned by host",
						});
					}
					yield* saveTextMemberEffect("config.json", () => {
						const { safe, omitted } = safeSettings(snapshot.settings);
						return encodeLine({
							settings: safe,
							...(typeof snapshot.settingsRevision === "number"
								? { settingsRevision: snapshot.settingsRevision }
								: {}),
							...(omitted > 0 ? { omitted } : {}),
						});
					});
				});

				const collectDoctor = Effect.gen(function* () {
					if (!ports.doctor) {
						unavailable.add("doctor.json");
						return;
					}
					const rows = yield* ports.doctor
						.run()
						.pipe(Effect.mapError((error) => toBundleError(error)));
					const scrub = (text: string) => scopeThreadIds(scrubber.scrubString(text));
					const safeRows = rows.map((row) => {
						const safe = diagnosticDoctorRow(row, redactor);
						const command = safe.command !== undefined ? scrub(safe.command) : undefined;
						return {
							code: scrub(safe.code),
							status: safe.status,
							detail: scrub(safe.detail),
							...(command !== undefined && (!thread || command === safe.command)
								? { command }
								: {}),
						};
					});
					const report = `${JSON.stringify(safeRows, null, 2)}\n`;
					if (Buffer.byteLength(report, "utf8") > MIB) {
						partial.add("doctor.json");
						return;
					}
					yield* saveTextMemberEffect("doctor.json", () => report);
				});

				const collectAudit = Effect.gen(function* () {
					const scope = thread !== undefined ? { scopedToThread: thread } : {};
					if (!ports.audit) {
						const verified = yield* Effect.result(
							verifyAuditChain(resolvedHome, undefined, ports.verifySignature),
						);
						if (verified._tag === "Failure" || verified.success.seq === 0) {
							unavailable.add("audit/summary.json");
							return;
						}
						const summary: BundleAuditSummary = {
							verification: verified.success,
							checkpointCount: 0,
							sampledRecords: 0,
							byKind: {},
							byOutcome: {},
							...scope,
						};
						yield* saveTextMemberEffect("audit/summary.json", () =>
							scopeThreadIds(encodeLine(summary)),
						);
						return;
					}
					const verification = yield* ports.audit
						.verify(undefined)
						.pipe(Effect.mapError((error) => toBundleError(error)));
					const checkpoints = yield* Effect.result(ports.audit.checkpoints(0, 500));
					const query = yield* Effect.result(
						ports.audit.query({
							since: new Date(since).toISOString(),
							...(thread !== undefined ? { thread } : {}),
							limit: 500,
						}),
					);
					if (query._tag === "Success" && query.success.nextSeq !== undefined) {
						partial.add("audit/summary.json");
					}
					const summary: BundleAuditSummary = {
						verification,
						checkpointCount:
							checkpoints._tag === "Success" ? checkpoints.success.checkpoints.length : 0,
						...summarizeAuditRecords(query._tag === "Success" ? query.success.records : []),
						...scope,
					};
					const encoded = scopeThreadIds(encodeLine(summary));
					if (Buffer.byteLength(encoded, "utf8") > BUNDLE_METADATA_BUDGET_BYTES) {
						partial.add("audit/summary.json");
						return;
					}
					yield* saveTextMemberEffect("audit/summary.json", () => encoded);
				});

				const collectOffers = async (signal: AbortSignal): Promise<BundleOffers> => {
					assertLive();
					const transcriptOffer =
						thread && ports.threadTranscript
							? await ports.threadTranscript(thread, signal)
							: undefined;
					const inventory = ports.minidumps ? await ports.minidumps(signal) : undefined;
					const dumps = inventory && "dumps" in inventory ? inventory.dumps : inventory;
					if (inventory && "incomplete" in inventory && inventory.incomplete) {
						(dumps && dumps.length > 0 ? partial : unavailable).add("minidumps");
					}

					// invariant(01-effect-v4-core-layers-protocol-store §RedactorLive): never include thread transcripts unless explicitly opted in with matching thread and confirmed title.
					if (selection.transcript) {
						const { title } = selection.transcript;
						if (
							!transcriptOffer ||
							selection.transcript.thread !== thread ||
							title !== transcriptOffer.title
						) {
							throw new DiagnosticBundleError({
								code: "consent_mismatch",
								message: "The thread title has changed or its transcript is unavailable",
							});
						}
						await saveStreamMember(
							"thread/transcript.jsonl",
							transcriptOffer.entries(title, signal),
							(entry) => Buffer.from(scopeThreadIds(encodeLine(entry)), "utf8"),
							signal,
						);
					}

					// invariant(01-effect-v4-core-layers-protocol-store §RedactorLive): never include process minidumps unless explicitly opted in.
					if (selection.minidumps === true) {
						if (!dumps || dumps.length === 0) unavailable.add("minidumps");
						for (const dump of dumps ?? []) {
							if (!MINIDUMP_NAME_RE.test(dump.id)) {
								throw new DiagnosticBundleError({
									code: "invalid_selection",
									message: "Invalid minidump identifier",
								});
							}
							await saveStreamMember(
								`minidumps/${dump.id}`,
								dump.read(signal),
								(chunk) => chunk,
								signal,
							);
						}
					}

					return {
						...(transcriptOffer && thread
							? { transcript: { thread, title: transcriptOffer.title } }
							: {}),
						...(dumps && dumps.length > 0 ? { minidumps: { count: dumps.length } } : {}),
					};
				};

				const stageWork = Effect.gen(function* () {
					yield* stage(collectFiles);
					yield* collectObservability;
					yield* collectThreadMeta;
					yield* collectConfiguration;
					const versions = ports.versions;
					yield* saveTextMemberEffect("versions.json", () =>
						encodeLine({
							app: versions?.app ?? null,
							daemon: versions?.daemon ?? null,
							runner: versions?.runner ?? null,
							engine: versions?.engine ?? null,
							bun: Bun.version,
							electron: versions?.electron ?? process.versions.electron ?? null,
							os: `${platform()} ${release()}`,
							architecture: arch(),
						}),
					);
					yield* collectDoctor;
					yield* collectAudit;
					const offers = yield* stage(collectOffers);

					const members = [...stagedFiles].sort((a, b) => compareMemberNames(a.name, b.name));
					const manifest: BundleManifest = {
						schemaVersion: 1,
						id,
						createdAt: new Date(now).toISOString(),
						since: new Date(since).toISOString(),
						...(thread !== undefined ? { thread } : {}),
						optIns: {
							transcript: selection.transcript !== undefined,
							minidumps: selection.minidumps === true,
						},
						members,
						partial: [...partial].sort(compareMemberNames),
						unavailable: [...unavailable].sort(compareMemberNames),
					};
					yield* saveTextMemberEffect(
						BUNDLE_MANIFEST_NAME,
						() => `${JSON.stringify(manifest, null, 2)}\n`,
					);
					const archiveBytes = yield* stage((signal) =>
						writeBundleArchive(temporary, stagedFiles, now, maxArchiveBytes, signal),
					);
					yield* Effect.try({
						try: () => {
							assertLive();
							renameSync(temporary, directory);
							syncDirectorySync(stageRoot);
							published = true;
						},
						catch: (error) => toBundleError(error),
					});

					if (ports.audit) {
						yield* ports.audit
							.append([
								{
									requestId: `diagnostics.bundle/${id}`,
									record: {
										at: new Date(now).toISOString(),
										kind: "diagnostics",
										...(selection.owner
											? {
													by: { kind: "owner_device", id: selection.owner },
													cause: { originClass: "owner", originPrincipal: selection.owner },
												}
											: {}),
										outcome: "done",
										...(thread !== undefined ? { thread } : {}),
									},
								},
							])
							.pipe(Effect.mapError((error) => toBundleError(error)));
					}

					return {
						id,
						directory,
						archivePath: join(directory, BUNDLE_ARCHIVE_NAME),
						archiveBytes,
						manifest,
						offers,
						files: members,
						partial: manifest.partial,
						unavailable: manifest.unavailable,
					} satisfies StagedBundleResult;
				});

				// invariant(01-effect-v4-core-layers-protocol-store §RedactorLive): convert port defects to typed DiagnosticBundleError while preserving interrupts, then mark staging disposed before removing .staging-* so a still-running worker can never recreate staged files.
				return yield* stageWork.pipe(
					Effect.catchCause((cause) =>
						Cause.hasInterruptsOnly(cause)
							? Effect.failCause(cause)
							: Effect.fail(toBundleError(Cause.squash(cause))),
					),
					Effect.onExit((exit) =>
						Exit.isSuccess(exit)
							? Effect.void
							: Effect.sync(() => {
									disposed = true;
									try {
										rmSync(published ? directory : temporary, { recursive: true, force: true });
									} catch {
										// invariant(01-effect-v4-core-layers-protocol-store §RedactorLive): best-effort cleanup of failed diagnostic staging directory must not mask primary error.
									}
								}),
					),
				);
			});

		return {
			create,
			readChunk: (id, offset) => readBundleChunk(ports.home, id, offset),
		};
	});
}

export function DiagnosticBundleLive(
	ports: DiagnosticBundlePorts,
): Layer.Layer<DiagnosticBundle, never, Redactor> {
	return Layer.effect(DiagnosticBundle, makeDiagnosticBundle(ports));
}

export interface DiagnosticSspRequest {
	readonly method: string;
	readonly params: unknown;
	readonly body: Uint8Array;
	readonly projectGrant?: unknown;
	readonly principal?: { readonly kind: string; readonly principalId: string };
}

function decodeOwnerCall(
	request: DiagnosticSspRequest,
	message: string,
): Effect.Effect<unknown, DiagnosticBundleError> {
	return Effect.try({
		try: () => {
			if (
				request.projectGrant !== undefined ||
				(request.principal !== undefined && request.principal.kind !== "device") ||
				request.body.byteLength > 0
			) {
				throw new DiagnosticBundleError({ code: "unauthorized", message });
			}
			const descriptor = sspMethodTable[request.method as keyof typeof sspMethodTable];
			return Schema.decodeUnknownSync(descriptor.params as Schema.Decoder<unknown, never>)(
				request.params,
			);
		},
		catch: (error) => toBundleError(error, "invalid_selection"),
	});
}

export function diagnosticBundleCalls(
	bundle: DiagnosticBundleService,
): (
	request: DiagnosticSspRequest,
) => Effect.Effect<
	{ readonly result: unknown; readonly body?: Uint8Array } | undefined,
	DiagnosticBundleError
> {
	return (request) =>
		Effect.gen(function* () {
			const { method } = request;
			if (method !== "diagnostics.bundle.create" && method !== "diagnostics.bundle.read") {
				return undefined;
			}
			const params = yield* decodeOwnerCall(
				request,
				"Diagnostic bundles require an owner device and inline arguments",
			);
			if (method === "diagnostics.bundle.read") {
				const { id, offset } = params as { readonly id: string; readonly offset: number };
				const chunk = yield* bundle.readChunk(id, offset);
				return { result: { offset, total: chunk.total }, body: chunk.bytes };
			}
			const { thread, since, transcript, minidumps } = params as BundleSelection;
			const staged = yield* bundle.create({
				...(thread !== undefined ? { thread } : {}),
				...(since !== undefined ? { since } : {}),
				...(transcript !== undefined ? { transcript } : {}),
				...(minidumps === true ? { minidumps: true } : {}),
				...(request.principal?.kind === "device" ? { owner: request.principal.principalId } : {}),
			});
			return {
				result: {
					id: staged.id,
					archiveBytes: staged.archiveBytes,
					files: staged.files.map((f) => ({ name: f.name, bytes: f.bytes })),
					partial: staged.partial,
					unavailable: staged.unavailable,
					...(Object.keys(staged.offers).length > 0 ? { offers: staged.offers } : {}),
				},
			};
		});
}

const LOG_SOURCES = new Set(["runner", "daemon", "broker", "service"]);

async function* newestLines(path: string, signal: AbortSignal): AsyncGenerator<string> {
	const file = await openPrivateFileHandle(path, fsConstants.O_RDONLY);
	if (!file) return;
	try {
		const stat = await file.stat();
		if (stat.nlink !== 1) throw new Error("Diagnostic log has multiple links");
		const chunk = Buffer.alloc(64 * 1024);
		let end = stat.size;
		let suffix = Buffer.alloc(0);
		let terminated = false;
		while (end > 0) {
			signal.throwIfAborted();
			const length = Math.min(end, chunk.length);
			end -= length;
			let offset = 0;
			while (offset < length) {
				const read = await file.read(chunk, offset, length - offset, end + offset);
				if (!read.bytesRead) throw new Error("Diagnostic log changed during read");
				offset += read.bytesRead;
			}
			const block = Buffer.concat([chunk.subarray(0, length), suffix]);
			let cut = block.length;
			for (let i = length - 1; i >= 0; i--) {
				if (block[i] !== 10) continue;
				if (terminated && i + 1 < cut) yield block.toString("utf8", i + 1, cut);
				terminated = true;
				cut = i;
			}
			if (cut > 64 * 1024) throw new Error("Diagnostic log line exceeds the writer limit");
			suffix = block.subarray(0, cut);
		}
		if (terminated && suffix.length > 0) yield suffix.toString("utf8");
	} finally {
		await file.close();
	}
}

interface TailParams {
	readonly source: string;
	readonly thread?: ThreadId;
	readonly since?: string;
	readonly level?: string;
	readonly limit: number;
}

async function readLogTail(
	home: string,
	params: TailParams,
	redactor: Pick<RedactorService, "diagnostic">,
	signal: AbortSignal,
): Promise<{ readonly lines: readonly string[] }> {
	if (
		!LOG_SOURCES.has(params.source) ||
		(params.level !== undefined && logLevelRank(params.level) < 0)
	) {
		throw new DiagnosticBundleError({
			code: "invalid_selection",
			message: "Unknown log source or level",
		});
	}
	let directory = join(home, "logs");
	if (params.source === "runner") {
		if (!params.thread) {
			throw new DiagnosticBundleError({
				code: "invalid_selection",
				message: "Runner logs require a thread",
			});
		}
		const threads = join(home, "threads");
		assertPrivateDirectorySync(threads);
		directory = join(threads, params.thread);
	}
	let available = params.limit;
	let wireBytes = Buffer.byteLength(JSON.stringify({ lines: [] }));
	const lines: string[] = [];
	const since = params.since ? Date.parse(params.since) : 0;
	const rank = params.level ? logLevelRank(params.level) : 0;
	for (const file of await diagnosticLogFiles(directory, params.source, signal)) {
		for await (const line of newestLines(join(directory, file.name), signal)) {
			for (const row of logRows(
				line,
				params.source,
				since,
				Number.POSITIVE_INFINITY,
				redactor,
				params.thread,
				() => undefined,
			)) {
				if (typeof row.lvl !== "string" || logLevelRank(row.lvl) < rank) continue;
				const clean = JSON.stringify(redactor.diagnostic(row));
				const bytes = Buffer.byteLength(clean) + 1;
				const wire = Buffer.byteLength(JSON.stringify(clean)) + (lines.length > 0 ? 1 : 0);
				if (bytes > available || wireBytes + wire > MIB) {
					return { lines: lines.reverse() };
				}
				wireBytes += wire;
				available -= bytes;
				lines.push(clean);
			}
		}
	}
	return { lines: lines.reverse() };
}

function enrichCrashMetadata(
	metadata: { readonly id: string; readonly occurredAt: number; readonly process: string },
	event: Record<string, RedactionValue> | undefined,
): { readonly id: string; readonly occurredAt: number; readonly process: string } & {
	readonly buildId?: string;
	readonly kind?: string;
} {
	if (
		!event ||
		event.process !== metadata.process ||
		event.occurredAt !== metadata.occurredAt ||
		typeof event.buildId !== "string" ||
		!(typeof event.exitCode === "number" || event.exitCode === null) ||
		!(typeof event.signal === "string" || typeof event.signal === "number" || event.signal === null)
	) {
		return metadata;
	}
	return { ...metadata, buildId: event.buildId, kind: crashKind(event.exitCode, event.signal) };
}

async function listCrashes(
	directory: string,
	params: { readonly from?: string; readonly to?: string; readonly limit?: number },
	redactor: Pick<RedactorService, "diagnostic">,
	signal: AbortSignal,
) {
	const earliest = params.from ? Date.parse(params.from) : 0;
	const latest = params.to ? Date.parse(params.to) : Number.POSITIVE_INFINITY;
	const crashes = await recentCrashFiles(directory, earliest, latest, params.limit ?? 50, signal);
	const rows: ReturnType<typeof enrichCrashMetadata>[] = [];
	for (const metadata of crashes) {
		const file = await readBundleInput(directory, metadata.id, MIB, false, signal);
		let event: Record<string, RedactionValue> | undefined;
		try {
			event = file && !file.partial ? crashRow(file.text, earliest, latest, redactor) : undefined;
		} catch {
			event = undefined;
		}
		rows.push(enrichCrashMetadata(metadata, event));
	}
	return { crashes: rows };
}

async function getCrash(
	directory: string,
	id: string,
	redactor: Pick<RedactorService, "diagnostic">,
	signal: AbortSignal,
): Promise<{
	readonly result?: unknown;
	readonly error?: { readonly code: "not_found"; readonly message: string };
}> {
	const artifact = crashFile(id);
	if (!artifact) {
		throw new DiagnosticBundleError({
			code: "invalid_selection",
			message: "Invalid crash record ID",
		});
	}
	const input = await readBundleInput(directory, id, MIB, false, signal);
	if (!input) {
		return { error: { code: "not_found", message: "Crash record was not found" } };
	}
	if (input.partial) {
		throw new DiagnosticBundleError({
			code: "size_limit_exceeded",
			message: "Crash record exceeds its storage limit",
		});
	}
	const row = crashRow(input.text, 0, Number.POSITIVE_INFINITY, redactor);
	if (
		!row ||
		row.occurredAt !== artifact.occurredAt ||
		row.process !== artifact.process ||
		typeof row.requestId !== "string" ||
		id !== `${row.occurredAt}.${row.requestId.replaceAll("-", "")}-${row.process}.json`
	) {
		throw new DiagnosticBundleError({
			code: "integrity_failed",
			message: "Crash record does not match its published identity",
		});
	}
	return { result: { crash: redactor.diagnostic(row) } };
}

export function diagnosticFileCalls(
	home: string,
	redactor: Pick<RedactorService, "diagnostic">,
): (request: DiagnosticSspRequest) => Effect.Effect<
	| {
			readonly result?: unknown;
			readonly error?: { readonly code: "not_found"; readonly message: string };
	  }
	| undefined,
	DiagnosticBundleError
> {
	return (request) =>
		Effect.gen(function* () {
			const { method } = request;
			if (
				method !== "diagnostics.logs.tail" &&
				method !== "diagnostics.crashes.list" &&
				method !== "diagnostics.crashes.get"
			) {
				return undefined;
			}
			const params = yield* decodeOwnerCall(
				request,
				"Diagnostic file reads require an owner session and inline arguments",
			);
			return yield* Effect.tryPromise({
				try: async (signal) => {
					const resolvedHome = resolve(home);
					assertPrivateDirectorySync(resolvedHome);
					const crashes = join(resolvedHome, "crashes");
					if (method === "diagnostics.logs.tail") {
						return {
							result: await readLogTail(resolvedHome, params as TailParams, redactor, signal),
						};
					}
					if (method === "diagnostics.crashes.list") {
						return { result: await listCrashes(crashes, params as object, redactor, signal) };
					}
					return await getCrash(crashes, (params as { readonly id: string }).id, redactor, signal);
				},
				catch: (error) => toBundleError(error),
			});
		});
}

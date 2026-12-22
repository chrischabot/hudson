import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	readFileSync,
	readSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";
import { MEBIBYTE } from "@hudson/protocol/limits";
import { ensurePrivateDirectorySync, openPrivateFileSync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

const MAX_MARKDOWN_IMAGES = 32;
const MAX_CAPTURED_IMAGE_BYTES = 25 * MEBIBYTE;
const MAX_SHELL_VIDEOS = 4;
const MAX_SHELL_VIDEO_BYTES = 16 * MEBIBYTE;
const SHELL_VIDEO_MTIME_SLACK_MS = 2_000;

type CapturedMediaKind = "image" | "video";

interface CapturedMediaRecord {
	readonly captureId: string;
	readonly threadId: string;
	readonly kind: CapturedMediaKind;
	readonly mediaType: string;
	readonly bytes: number;
	readonly sha256: string;
	readonly originalPath: string;
	readonly capturedPath: string;
	readonly streamUrl: string;
	readonly capturedAtMs: number;
}

class MediaCaptureError extends Data.TaggedError("MediaCaptureError")<{
	readonly code: "forbidden_path" | "invalid_media" | "too_large" | "not_found" | "io";
	readonly message: string;
}> {}

interface CaptureMarkdownImagesInput {
	readonly threadId: string;
	readonly captureRoot: string;
	readonly workspaceDir: string;
	readonly markdown: string;
	readonly extraTmpRoots?: readonly string[] | undefined;
}

interface HarvestShellVideosInput {
	readonly threadId: string;
	readonly captureRoot: string;
	readonly workspaceDir: string;
	readonly callStartMs: number;
	readonly commandText: string;
	readonly candidatePaths?: readonly string[] | undefined;
	readonly extraTmpRoots?: readonly string[] | undefined;
}

interface MediaCaptureService {
	readonly captureMarkdownImages: (
		input: CaptureMarkdownImagesInput,
	) => Effect.Effect<readonly CapturedMediaRecord[], MediaCaptureError>;
	readonly harvestShellVideos: (
		input: HarvestShellVideosInput,
	) => Effect.Effect<readonly CapturedMediaRecord[], MediaCaptureError>;
	readonly readCaptureMetadata: (
		captureRoot: string,
		threadId: string,
		captureId: string,
	) => Effect.Effect<CapturedMediaRecord | undefined, MediaCaptureError>;
}

export class MediaCapture extends Context.Service<MediaCapture, MediaCaptureService>()(
	"@hudson/agent/MediaCapture",
) {}

const PROTECTED_SYSTEM_PREFIXES = [
	"/etc",
	"/private/etc",
	"/System",
	"/usr",
	"/bin",
	"/sbin",
	"/var/db",
	"/private/var/db",
	"/proc",
	"/sys",
	"/dev",
	"/root",
];

const PROTECTED_SEGMENTS = new Set([".git", ".ssh", ".gnupg", ".aws", "thread.sqlite", ".hudson"]);

const MP4_FTYP_BRANDS = new Set([
	"isom",
	"iso2",
	"iso3",
	"iso4",
	"iso5",
	"iso6",
	"iso7",
	"iso8",
	"iso9",
	"mp41",
	"mp42",
	"mp71",
	"avc1",
	"hvc1",
	"hev1",
	"M4V ",
	"M4VP",
	"M4VH",
	"mmp4",
	"f4v ",
	"f4p ",
	"3gp4",
	"3gp5",
	"3gp6",
	"3gp7",
	"3gp8",
	"3gp9",
	"3g2a",
	"3g2b",
	"3g2c",
	"dash",
	"qt  ",
]);

function isUnderDir(candidate: string, rootDir: string): boolean {
	const rel = relative(rootDir, candidate);
	return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function hasProtectedPathPart(targetPath: string): boolean {
	const parts = targetPath.split(/[\\/]/u);
	return parts.some((part) => PROTECTED_SEGMENTS.has(part.toLowerCase()));
}

function buildProtectedHomeRoots(): readonly string[] {
	const home = homedir();
	return [
		join(home, ".ssh"),
		join(home, ".gnupg"),
		join(home, ".aws"),
		join(home, ".config", "gh"),
		join(home, ".config", "gcloud"),
		join(home, ".kube"),
		join(home, ".docker"),
	];
}

function isProtectedAbsolutePath(canonicalPath: string): boolean {
	if (hasProtectedPathPart(canonicalPath)) return true;
	for (const sysPrefix of PROTECTED_SYSTEM_PREFIXES) {
		if (isUnderDir(canonicalPath, sysPrefix)) return true;
	}
	for (const homeSecret of buildProtectedHomeRoots()) {
		if (isUnderDir(canonicalPath, homeSecret)) return true;
	}
	return false;
}

function allowedCaptureRoots(
	workspaceDir: string,
	extraTmpRoots?: readonly string[],
): readonly string[] {
	const candidates = [workspaceDir, tmpdir(), ...(extraTmpRoots ?? [])];
	const resolved: string[] = [];
	for (const dir of candidates) {
		try {
			const real = realpathSync(dir);
			if (!resolved.includes(real)) resolved.push(real);
		} catch {}
	}
	return resolved;
}

function readPinnedCaptureSource(options: {
	readonly rawPath: string;
	readonly workspaceDir: string;
	readonly extraTmpRoots?: readonly string[] | undefined;
	readonly maxBytes: number;
	readonly minMtimeMs?: number | undefined;
}): { readonly canonicalPath: string; readonly bytes: Uint8Array } | null {
	const { rawPath, workspaceDir, extraTmpRoots, maxBytes, minMtimeMs } = options;
	if (!rawPath || rawPath.includes("\0")) return null;
	const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspaceDir, rawPath);
	const roots = allowedCaptureRoots(workspaceDir, extraTmpRoots);
	if (roots.length === 0) return null;

	const segments = candidate.split(sep).filter(Boolean);
	let cursor = candidate.startsWith(sep) ? sep : "";
	for (const segment of segments) {
		cursor = cursor === sep ? `${sep}${segment}` : join(cursor, segment);
		if (PROTECTED_SEGMENTS.has(segment.toLowerCase())) return null;
		const st = lstatSync(cursor, { throwIfNoEntry: false });
		if (!st) return null;
		if (st.isSymbolicLink()) {
			let linkTarget: string;
			try {
				linkTarget = realpathSync(cursor);
			} catch {
				return null;
			}
			const withinAllowed = roots.some((root) => isUnderDir(linkTarget, root));
			if (!withinAllowed || isProtectedAbsolutePath(linkTarget)) return null;
		}
	}

	const finalStat = lstatSync(candidate, { throwIfNoEntry: false });
	if (!finalStat || finalStat.isSymbolicLink() || !finalStat.isFile()) return null;

	const fd = openPrivateFileSync(candidate, constants.O_RDONLY);
	try {
		const fdStat = fstatSync(fd);
		if (!fdStat.isFile() || fdStat.size <= 0 || fdStat.size > maxBytes) return null;
		if (minMtimeMs !== undefined && fdStat.mtimeMs < minMtimeMs) return null;
		const canonicalPath = realpathSync(candidate);
		if (isProtectedAbsolutePath(canonicalPath)) return null;
		if (!roots.some((root) => isUnderDir(canonicalPath, root))) return null;
		const buf = Buffer.allocUnsafe(fdStat.size);
		let totalRead = 0;
		while (totalRead < fdStat.size) {
			const n = readSync(fd, buf, totalRead, fdStat.size - totalRead, totalRead);
			if (n <= 0) break;
			totalRead += n;
		}
		if (totalRead === 0) return null;
		return { canonicalPath, bytes: buf.subarray(0, totalRead) };
	} finally {
		closeSync(fd);
	}
}

function detectRasterImageMediaType(
	header: Uint8Array,
): { readonly mediaType: string; readonly ext: string } | null {
	if (
		header.byteLength >= 8 &&
		header[0] === 0x89 &&
		header[1] === 0x50 &&
		header[2] === 0x4e &&
		header[3] === 0x47 &&
		header[4] === 0x0d &&
		header[5] === 0x0a &&
		header[6] === 0x1a &&
		header[7] === 0x0a
	) {
		return { mediaType: "image/png", ext: "png" };
	}
	if (header.byteLength >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
		return { mediaType: "image/jpeg", ext: "jpg" };
	}
	if (
		header.byteLength >= 6 &&
		header[0] === 0x47 &&
		header[1] === 0x49 &&
		header[2] === 0x46 &&
		header[3] === 0x38 &&
		(header[4] === 0x37 || header[4] === 0x39) &&
		header[5] === 0x61
	) {
		return { mediaType: "image/gif", ext: "gif" };
	}
	if (
		header.byteLength >= 12 &&
		header[0] === 0x52 &&
		header[1] === 0x49 &&
		header[2] === 0x46 &&
		header[3] === 0x46 &&
		header[8] === 0x57 &&
		header[9] === 0x45 &&
		header[10] === 0x42 &&
		header[11] === 0x50
	) {
		return { mediaType: "image/webp", ext: "webp" };
	}
	return null;
}

function detectShellVideoMediaType(
	header: Uint8Array,
	filePath: string,
): { readonly mediaType: string; readonly ext: string } | null {
	if (
		header.byteLength >= 12 &&
		header[4] === 0x66 &&
		header[5] === 0x74 &&
		header[6] === 0x79 &&
		header[7] === 0x70
	) {
		const boxSize =
			(((header[0] ?? 0) << 24) |
				((header[1] ?? 0) << 16) |
				((header[2] ?? 0) << 8) |
				(header[3] ?? 0)) >>>
			0;
		const boxEnd = boxSize === 0 ? header.byteLength : Math.min(header.byteLength, boxSize);
		const majorBrand = Buffer.from(header.subarray(8, 12)).toString("ascii");
		const brands: string[] = [majorBrand];
		for (let off = 16; off + 4 <= boxEnd; off += 4) {
			brands.push(Buffer.from(header.subarray(off, off + 4)).toString("ascii"));
		}
		for (const brand of brands) {
			if (MP4_FTYP_BRANDS.has(brand)) {
				const ext = extname(filePath).toLowerCase() === ".mov" || brand === "qt  " ? "mov" : "mp4";
				return {
					mediaType: ext === "mov" ? "video/quicktime" : "video/mp4",
					ext,
				};
			}
		}
	}
	if (
		header.byteLength >= 4 &&
		header[0] === 0x1a &&
		header[1] === 0x45 &&
		header[2] === 0xdf &&
		header[3] === 0xa3
	) {
		const probe = Buffer.from(header.subarray(0, Math.min(64, header.byteLength))).toString(
			"latin1",
		);
		if (probe.includes("webm") || extname(filePath).toLowerCase() === ".webm") {
			return { mediaType: "video/webm", ext: "webm" };
		}
	}
	return null;
}

function extractMarkdownImagePaths(markdown: string): readonly string[] {
	const results: string[] = [];
	const seen = new Set<string>();
	const pattern = /!\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/gu;
	for (const match of markdown.matchAll(pattern)) {
		if (results.length >= MAX_MARKDOWN_IMAGES) break;
		let raw = (match[1] ?? "").trim();
		if (raw.startsWith("<") && raw.endsWith(">")) raw = raw.slice(1, -1).trim();
		if (raw.length === 0 || /^(?:https?:|data:|blob:|javascript:|mailto:|#)/iu.test(raw)) {
			continue;
		}
		if (raw.startsWith("file://")) {
			try {
				raw = new URL(raw).pathname;
			} catch {
				continue;
			}
		}
		if (!seen.has(raw)) {
			seen.add(raw);
			results.push(raw);
		}
	}
	return results;
}

function extractShellVideoPaths(commandText: string): readonly string[] {
	const results: string[] = [];
	const seen = new Set<string>();
	const pattern = /(?:["']([^"'\n]+\.(?:mp4|mov|webm))["']|([^\s"'`|&;<>]+\.(?:mp4|mov|webm)))/giu;
	for (const match of commandText.matchAll(pattern)) {
		const path = (match[1] ?? match[2] ?? "").trim();
		if (path.length > 0 && !seen.has(path)) {
			seen.add(path);
			results.push(path);
		}
	}
	return results;
}

function threadCapturesDir(captureRoot: string, threadId: string): string {
	if (!/^[A-Za-z0-9_-]{4,128}$/u.test(threadId)) {
		throw new MediaCaptureError({
			code: "forbidden_path",
			message: `Invalid threadId for media capture: ${threadId}`,
		});
	}
	const rootDir = ensurePrivateDirectorySync(captureRoot, { recursive: true }).canonicalPath;
	const capturesBase = ensurePrivateDirectorySync(join(rootDir, "captures"), {
		recursive: true,
		stopAt: rootDir,
	}).canonicalPath;
	return ensurePrivateDirectorySync(join(capturesBase, threadId), {
		recursive: true,
		stopAt: capturesBase,
	}).canonicalPath;
}

function persistCapturedFile(input: {
	readonly captureRoot: string;
	readonly threadId: string;
	readonly kind: CapturedMediaKind;
	readonly mediaType: string;
	readonly ext: string;
	readonly originalPath: string;
	readonly bytes: Uint8Array;
	readonly nowMs: number;
}): CapturedMediaRecord {
	const dir = threadCapturesDir(input.captureRoot, input.threadId);
	const digest = sha256Hex(input.bytes);
	const captureId = `${input.kind === "video" ? "vid" : "img"}_${digest.slice(0, 24)}`;
	const filename = `${captureId}.${input.ext}`;
	const capturedPath = join(dir, filename);
	if (!lstatSync(capturedPath, { throwIfNoEntry: false })) {
		writeFileSync(capturedPath, input.bytes, { mode: 0o600 });
	}
	const record: CapturedMediaRecord = {
		captureId,
		threadId: input.threadId,
		kind: input.kind,
		mediaType: input.mediaType,
		bytes: input.bytes.byteLength,
		sha256: digest,
		originalPath: input.originalPath,
		capturedPath,
		streamUrl: `hudson-media://${encodeURIComponent(input.threadId)}/${encodeURIComponent(captureId)}`,
		capturedAtMs: input.nowMs,
	};
	writeFileSync(join(dir, `${captureId}.json`), JSON.stringify(record), { mode: 0o600 });
	return record;
}

function makeMediaCaptureService(): MediaCaptureService {
	return {
		captureMarkdownImages: (input) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const rawPaths = extractMarkdownImagePaths(input.markdown).slice(0, MAX_MARKDOWN_IMAGES);
				return yield* Effect.try({
					try: () => {
						const records: CapturedMediaRecord[] = [];
						for (const rawPath of rawPaths) {
							let source: ReturnType<typeof readPinnedCaptureSource>;
							try {
								source = readPinnedCaptureSource({
									rawPath,
									workspaceDir: input.workspaceDir,
									extraTmpRoots: input.extraTmpRoots,
									maxBytes: MAX_CAPTURED_IMAGE_BYTES,
								});
							} catch {
								continue;
							}
							if (!source) continue;
							const detected = detectRasterImageMediaType(source.bytes.subarray(0, 32));
							if (!detected) continue;
							records.push(
								persistCapturedFile({
									captureRoot: input.captureRoot,
									threadId: input.threadId,
									kind: "image",
									mediaType: detected.mediaType,
									ext: detected.ext,
									originalPath: source.canonicalPath,
									bytes: source.bytes,
									nowMs,
								}),
							);
						}
						return records;
					},
					catch: (error) =>
						error instanceof MediaCaptureError
							? error
							: new MediaCaptureError({
									code: "io",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
			}),

		harvestShellVideos: (input) =>
			Effect.gen(function* () {
				const nowMs = yield* Clock.currentTimeMillis;
				const combined = [
					...(input.candidatePaths ?? []),
					...extractShellVideoPaths(input.commandText),
				];
				const unique = [...new Set(combined)];
				return yield* Effect.try({
					try: () => {
						const records: CapturedMediaRecord[] = [];
						for (const rawPath of unique) {
							if (records.length >= MAX_SHELL_VIDEOS) break;
							let source: ReturnType<typeof readPinnedCaptureSource>;
							try {
								source = readPinnedCaptureSource({
									rawPath,
									workspaceDir: input.workspaceDir,
									extraTmpRoots: input.extraTmpRoots,
									maxBytes: MAX_SHELL_VIDEO_BYTES,
									minMtimeMs: input.callStartMs - SHELL_VIDEO_MTIME_SLACK_MS,
								});
							} catch {
								continue;
							}
							if (!source) continue;
							const detected = detectShellVideoMediaType(
								source.bytes.subarray(0, 64),
								source.canonicalPath,
							);
							if (!detected) continue;
							records.push(
								persistCapturedFile({
									captureRoot: input.captureRoot,
									threadId: input.threadId,
									kind: "video",
									mediaType: detected.mediaType,
									ext: detected.ext,
									originalPath: source.canonicalPath,
									bytes: source.bytes,
									nowMs,
								}),
							);
						}
						return records;
					},
					catch: (error) =>
						error instanceof MediaCaptureError
							? error
							: new MediaCaptureError({
									code: "io",
									message: error instanceof Error ? error.message : String(error),
								}),
				});
			}),

		readCaptureMetadata: (captureRoot, threadId, captureId) =>
			Effect.try({
				try: () => {
					if (!/^(?:img|vid)_[a-f0-9]{24}$/u.test(captureId)) return undefined;
					const dir = threadCapturesDir(captureRoot, threadId);
					const metaPath = join(dir, `${captureId}.json`);
					const st = lstatSync(metaPath, { throwIfNoEntry: false });
					if (!st || st.isSymbolicLink() || !st.isFile()) return undefined;
					const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as CapturedMediaRecord;
					if (
						dirname(parsed.capturedPath) !== dir ||
						basename(parsed.capturedPath).includes("..")
					) {
						return undefined;
					}
					return parsed;
				},
				catch: (error) =>
					error instanceof MediaCaptureError
						? error
						: new MediaCaptureError({
								code: "io",
								message: error instanceof Error ? error.message : String(error),
							}),
			}),
	};
}

export const MediaCaptureLive: Layer.Layer<MediaCapture> = Layer.sync(
	MediaCapture,
	makeMediaCaptureService,
);

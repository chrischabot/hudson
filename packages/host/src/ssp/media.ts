import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	readFileSync,
	readSync,
	realpathSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import {
	MEDIA_STREAM_LRU_CAP,
	MEDIA_STREAM_MAX_CHUNK_BYTES,
	type MediaOpenStreamParams,
	type MediaOpenStreamResult,
	mediaContracts,
} from "@hudson/protocol/ssp/media";
import { openPrivateFileSync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import { contracted, type SspDeps, type SspHandlers } from "./context.ts";

const CAPTURE_ID_RE = /^(?:img|vid)_[a-f0-9]{24}$/u;
const RANGE_HEADER_RE = /^bytes=(\d*)-(\d*)$/iu;

interface CachedMediaStreamMeta {
	readonly streamId: string;
	readonly threadId: string;
	readonly captureId: string;
	readonly filePath: string;
	readonly mediaType: string;
	readonly totalBytes: number;
}

const MIME_FOR_EXT: Readonly<Record<string, string>> = {
	".mp4": "video/mp4",
	".mov": "video/quicktime",
	".webm": "video/webm",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
};

function resolveCapturedFile(
	captureRoot: string,
	threadId: string,
	captureId: string,
): CachedMediaStreamMeta {
	if (!CAPTURE_ID_RE.test(captureId)) {
		throw new HostCallError({ code: "invalid", message: `Invalid captureId: ${captureId}` });
	}
	const dir = join(captureRoot, "captures", threadId);
	const dirStat = lstatSync(dir, { throwIfNoEntry: false });
	if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
		throw new HostCallError({ code: "not_found", message: `Capture not found: ${captureId}` });
	}
	const canonicalDir = realpathSync(dir);
	const metaPath = join(canonicalDir, `${captureId}.json`);
	const metaStat = lstatSync(metaPath, { throwIfNoEntry: false });
	if (metaStat?.isFile() && !metaStat.isSymbolicLink()) {
		const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as {
			readonly capturedPath?: unknown;
			readonly mediaType?: unknown;
		};
		if (typeof parsed.capturedPath === "string" && typeof parsed.mediaType === "string") {
			const candidate = join(canonicalDir, basename(parsed.capturedPath));
			const fd = openPrivateFileSync(candidate, constants.O_RDONLY, canonicalDir);
			try {
				const st = fstatSync(fd);
				if (!st.isFile()) {
					throw new HostCallError({ code: "not_found", message: "Captured media is not a file." });
				}
				return {
					streamId: `${threadId}:${captureId}`,
					threadId,
					captureId,
					filePath: realpathSync(candidate),
					mediaType: parsed.mediaType,
					totalBytes: st.size,
				};
			} finally {
				closeSync(fd);
			}
		}
	}
	for (const [ext, mediaType] of Object.entries(MIME_FOR_EXT)) {
		const candidate = join(canonicalDir, `${captureId}${ext}`);
		const st = lstatSync(candidate, { throwIfNoEntry: false });
		if (st?.isFile() && !st.isSymbolicLink()) {
			return {
				streamId: `${threadId}:${captureId}`,
				threadId,
				captureId,
				filePath: realpathSync(candidate),
				mediaType,
				totalBytes: st.size,
			};
		}
	}
	throw new HostCallError({ code: "not_found", message: `Captured media not found: ${captureId}` });
}

function readByteSlice(filePath: string, offset: number, length: number): Uint8Array {
	const fd = openPrivateFileSync(filePath, constants.O_RDONLY, dirname(filePath));
	try {
		const buf = Buffer.alloc(length);
		const read = readSync(fd, buf, 0, length, offset);
		return buf.subarray(0, read);
	} finally {
		closeSync(fd);
	}
}

export function handleMediaRangeHttpRequest(req: Request, captureRoot: string): Response {
	const url = new URL(req.url);
	const parts = url.pathname.split("/").filter(Boolean);
	const threadId = url.hostname?.startsWith("thr_") ? url.hostname : parts[0];
	const captureId = url.hostname?.startsWith("thr_") ? parts[0] : parts[1];
	if (!threadId || !captureId) {
		return new Response("Missing media identifiers", { status: 400 });
	}
	let meta: CachedMediaStreamMeta;
	try {
		meta = resolveCapturedFile(captureRoot, threadId, captureId);
	} catch (error) {
		const status = error instanceof HostCallError && error.code === "invalid" ? 400 : 404;
		return new Response(error instanceof Error ? error.message : "Not found", { status });
	}

	const rangeHeader = req.headers.get("range");
	if (!rangeHeader) {
		const slice = readByteSlice(
			meta.filePath,
			0,
			Math.min(meta.totalBytes, MEDIA_STREAM_MAX_CHUNK_BYTES),
		);
		const isFull = slice.byteLength === meta.totalBytes;
		return new Response(slice.slice().buffer, {
			status: isFull ? 200 : 206,
			headers: {
				"Content-Type": meta.mediaType,
				"Accept-Ranges": "bytes",
				"Content-Length": String(slice.byteLength),
				"Cache-Control": "no-store",
				...(isFull
					? {}
					: {
							"Content-Range": `bytes 0-${Math.max(0, slice.byteLength - 1)}/${meta.totalBytes}`,
						}),
			},
		});
	}

	const match = RANGE_HEADER_RE.exec(rangeHeader.trim());
	if (!match) {
		return new Response("Malformed Range header", {
			status: 416,
			headers: { "Content-Range": `bytes */${meta.totalBytes}` },
		});
	}
	const rawStart = match[1] ?? "";
	const rawEnd = match[2] ?? "";
	let start: number;
	let end: number;
	if (rawStart === "" && rawEnd !== "") {
		const suffix = Number(rawEnd);
		start = Math.max(0, meta.totalBytes - suffix);
		end = meta.totalBytes - 1;
	} else {
		start = Number(rawStart);
		end = rawEnd === "" ? meta.totalBytes - 1 : Number(rawEnd);
	}
	if (
		!Number.isSafeInteger(start) ||
		!Number.isSafeInteger(end) ||
		start < 0 ||
		start >= meta.totalBytes ||
		end < start
	) {
		return new Response("Requested range not satisfiable", {
			status: 416,
			headers: { "Content-Range": `bytes */${meta.totalBytes}` },
		});
	}
	const clampedEnd = Math.min(meta.totalBytes - 1, end, start + MEDIA_STREAM_MAX_CHUNK_BYTES - 1);
	const length = clampedEnd - start + 1;
	const bytes = readByteSlice(meta.filePath, start, length);
	return new Response(bytes.slice().buffer, {
		status: 206,
		headers: {
			"Content-Type": meta.mediaType,
			"Accept-Ranges": "bytes",
			"Content-Length": String(bytes.byteLength),
			"Content-Range": `bytes ${start}-${start + bytes.byteLength - 1}/${meta.totalBytes}`,
			"Cache-Control": "no-store",
		},
	});
}

export const makeMediaHandlers = (deps: SspDeps): SspHandlers => {
	const lru = new Map<string, CachedMediaStreamMeta>();

	const rememberStream = (meta: CachedMediaStreamMeta): void => {
		lru.delete(meta.streamId);
		lru.set(meta.streamId, meta);
		while (lru.size > MEDIA_STREAM_LRU_CAP) {
			const oldest = lru.keys().next();
			if (oldest.done) break;
			lru.delete(oldest.value);
		}
	};

	return {
		"media.openStream": contracted(
			(call) =>
				Effect.gen(function* () {
					const params = call.params as MediaOpenStreamParams;
					const threadRow = yield* deps.store
						.read((tx) =>
							tx.get<{
								readonly directory_path: string;
								readonly lifecycle: string;
								readonly placement_state: string;
							}>(
								"SELECT directory_path, lifecycle, placement_state FROM threads WHERE thread_id = ?",
								params.threadId,
							),
						)
						.pipe(Effect.mapError(mapStoreErr));
					if (!threadRow || threadRow.lifecycle === "deleted") {
						return yield* new HostCallError({
							code: "unknown_thread",
							message: `Thread ${params.threadId} not found`,
						});
					}
					if (threadRow.placement_state !== "here") {
						return yield* new HostCallError({
							code: "fenced",
							message: `Thread ${params.threadId} is not placed on this host`,
						});
					}

					const streamKey = `${params.threadId}:${params.captureId}`;
					let meta = lru.get(streamKey);
					if (meta === undefined) {
						meta = yield* Effect.try({
							try: () => resolveCapturedFile(deps.layout.home, params.threadId, params.captureId),
							catch: (err) =>
								err instanceof HostCallError
									? err
									: new HostCallError({
											code: "not_found",
											message: err instanceof Error ? err.message : String(err),
										}),
						});
					}
					rememberStream(meta);

					const offset = params.offset ?? 0;
					if (offset >= meta.totalBytes && meta.totalBytes > 0) {
						return yield* new HostCallError({
							code: "invalid",
							message: `Requested offset ${offset} exceeds media size ${meta.totalBytes}.`,
						});
					}
					const maxChunk = Math.min(
						MEDIA_STREAM_MAX_CHUNK_BYTES,
						params.length ?? MEDIA_STREAM_MAX_CHUNK_BYTES,
					);
					const readLen = Math.max(0, Math.min(maxChunk, meta.totalBytes - offset));
					const bytes =
						readLen > 0 ? readByteSlice(meta.filePath, offset, readLen) : new Uint8Array(0);
					const endOffset = offset + bytes.byteLength;
					const statusCode = params.offset !== undefined || endOffset < meta.totalBytes ? 206 : 200;
					const contentRange =
						meta.totalBytes === 0
							? "bytes */0"
							: `bytes ${offset}-${Math.max(offset, endOffset - 1)}/${meta.totalBytes}`;

					const result: MediaOpenStreamResult = {
						streamId: meta.streamId,
						threadId: params.threadId,
						captureId: params.captureId,
						mediaType: meta.mediaType,
						totalBytes: meta.totalBytes,
						offset,
						endOffset,
						statusCode,
						contentRange,
						chunkBase64: Buffer.from(bytes).toString("base64"),
						eof: endOffset >= meta.totalBytes,
					};
					return result;
				}),
			deps.store,
			mediaContracts["media.openStream"],
		),
	};
};

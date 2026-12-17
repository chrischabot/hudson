import { createHash } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	readFileSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { base64UrlDecode, base64UrlEncode } from "@hudson/protocol/crypto";
import { MEBIBYTE } from "@hudson/protocol/limits";
import { ensurePrivateDirectorySync, openPrivateFileSync } from "@hudson/store/fs";
import * as Effect from "effect/Effect";
import { mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { SspDeps, SspHandlers } from "./context.ts";
import { callThreadRunner } from "./runner-call.ts";

const HASH_RE = /^[a-f0-9]{64}$/u;
const MAX_BLOB_UPLOAD_BYTES = 50 * MEBIBYTE;

const hasControlChars = (value: string) => {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
	}
	return false;
};

const unlinkIfPresent = (path: string) => {
	try {
		unlinkSync(path);
	} catch (error) {
		if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
			throw error;
		}
	}
};

const requireHash = (value: unknown) =>
	typeof value === "string" && HASH_RE.test(value)
		? Effect.succeed(value)
		: Effect.fail(new HostCallError({ code: "invalid", message: "A sha256 hash is required" }));

const attempt = <A>(run: () => A) =>
	Effect.try({
		try: run,
		catch: (error) =>
			error instanceof HostCallError
				? error
				: new HostCallError({
						code: "unavailable",
						message: error instanceof Error ? error.message : String(error),
					}),
	});

export const makeBlobHandlers = (deps: SspDeps): SspHandlers => {
	const { blobs, layout } = deps;
	const staging = () =>
		ensurePrivateDirectorySync(join(layout.blobsDir, "staging"), {
			recursive: true,
			stopAt: layout.blobsDir,
		}).canonicalPath;
	const stored = (hash: string) =>
		lstatSync(join(blobs.rootDir, hash.slice(0, 2), hash), { throwIfNoEntry: false })?.isFile() ===
		true;
	const partSize = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;
	const cleanupStaging = (dir: string, hash: string) => {
		for (const suffix of [".part", ".json"]) {
			const target = join(dir, hash + suffix);
			const targetStat = lstatSync(target, { throwIfNoEntry: false });
			if (targetStat && !targetStat.isDirectory()) {
				unlinkIfPresent(target);
			}
		}
	};
	const readManifest = (hash: string) => {
		const manifestPath = join(staging(), `${hash}.json`);
		const st = lstatSync(manifestPath, { throwIfNoEntry: false });
		if (!st?.isFile()) {
			throw new HostCallError({ code: "invalid", message: "Blob upload has not begun" });
		}
		try {
			const raw = readFileSync(manifestPath, "utf8");
			const parsed = JSON.parse(raw) as unknown;
			if (!parsed || typeof parsed !== "object") {
				throw new HostCallError({ code: "invalid", message: "Invalid blob upload manifest" });
			}
			return parsed as { size: number; mime: string };
		} catch (error) {
			if (error instanceof HostCallError) throw error;
			throw new HostCallError({ code: "invalid", message: "Invalid blob upload manifest" });
		}
	};
	return {
		"blob.put.begin": ({ params }) =>
			Effect.gen(function* () {
				const hash = yield* requireHash(params.hash);
				const size = Number(params.size);
				if (!Number.isSafeInteger(size) || size < 0)
					return yield* new HostCallError({ code: "invalid", message: "Invalid blob size" });
				const rawMime = params.mime;
				if (
					rawMime !== undefined &&
					(typeof rawMime !== "string" ||
						rawMime.length === 0 ||
						rawMime.length > 255 ||
						hasControlChars(rawMime))
				)
					return yield* new HostCallError({ code: "invalid", message: "Invalid blob media type" });
				const mime = rawMime ?? "application/octet-stream";
				if (size > MAX_BLOB_UPLOAD_BYTES)
					return yield* new HostCallError({
						code: "too_large",
						message: "Blob upload exceeds maximum size",
					});
				return yield* attempt(() => {
					if (stored(hash)) return { have: true, offset: size };
					const dir = staging();
					const partPath = join(dir, `${hash}.part`);
					const manifestPath = join(dir, `${hash}.json`);
					const existingPart = lstatSync(partPath, { throwIfNoEntry: false });
					let existingManifestSize: number | undefined;
					try {
						const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as { size?: unknown };
						if (typeof parsed.size === "number") existingManifestSize = parsed.size;
					} catch {}
					if (
						(existingPart !== undefined && (!existingPart.isFile() || existingPart.size > size)) ||
						(existingManifestSize !== undefined && existingManifestSize !== size)
					) {
						unlinkIfPresent(partPath);
						unlinkIfPresent(manifestPath);
					}
					writeFileSync(manifestPath, JSON.stringify({ size, mime }), {
						mode: 0o600,
					});
					return { have: false, offset: partSize(partPath) };
				});
			}),
		"blob.put.part": ({ params }) =>
			Effect.gen(function* () {
				const hash = yield* requireHash(params.hash);
				if (!Number.isSafeInteger(params.offset) || Number(params.offset) < 0)
					return yield* new HostCallError({ code: "invalid", message: "Invalid blob offset" });
				const bytes = yield* Effect.try({
					try: () =>
						typeof params.dataBase64Url === "string"
							? base64UrlDecode(params.dataBase64Url)
							: new Uint8Array(0),
					catch: () =>
						new HostCallError({ code: "invalid", message: "Invalid blob chunk encoding" }),
				});
				return yield* attempt(() => {
					const path = join(staging(), `${hash}.part`);
					const st = lstatSync(path, { throwIfNoEntry: false });
					if (st !== undefined && !st.isFile())
						throw new HostCallError({ code: "invalid", message: "Invalid blob staging file" });
					const manifest = readManifest(hash);
					const offset = st?.size ?? 0;
					if (params.offset !== offset)
						throw new HostCallError({
							code: "conflict",
							message: `Upload resumes at offset ${offset}`,
						});
					if (!Number.isSafeInteger(manifest.size) || manifest.size < 0)
						throw new HostCallError({ code: "invalid", message: "Invalid blob size" });
					if (
						manifest.size > MAX_BLOB_UPLOAD_BYTES ||
						offset + bytes.byteLength > manifest.size ||
						offset + bytes.byteLength > MAX_BLOB_UPLOAD_BYTES
					)
						throw new HostCallError({ code: "too_large", message: "Upload exceeds maximum size" });
					appendFileSync(path, bytes, { mode: 0o600 });
					return { offset: offset + bytes.byteLength };
				});
			}),
		"blob.put.end": ({ params }) =>
			Effect.gen(function* () {
				const hash = yield* requireHash(params.hash);
				if (yield* attempt(() => stored(hash))) return { sha256: hash, stored: true };
				const { bytes, manifest } = yield* attempt(() => {
					const dir = staging();
					const path = join(dir, `${hash}.part`);
					const manifest = readManifest(hash);
					if (!Number.isSafeInteger(manifest.size) || manifest.size < 0) {
						cleanupStaging(dir, hash);
						throw new HostCallError({ code: "invalid", message: "Invalid blob size" });
					}
					if (manifest.size > MAX_BLOB_UPLOAD_BYTES) {
						cleanupStaging(dir, hash);
						throw new HostCallError({
							code: "too_large",
							message: "Blob upload exceeds maximum size",
						});
					}
					const st = lstatSync(path, { throwIfNoEntry: false });
					if (
						(st !== undefined && !st.isFile()) ||
						(manifest.size > 0 && !st?.isFile()) ||
						(st?.size ?? 0) !== manifest.size
					) {
						cleanupStaging(dir, hash);
						throw new HostCallError({
							code: "invalid",
							message: "Uploaded bytes do not match declared size",
						});
					}
					const bytes =
						manifest.size === 0 && !st ? new Uint8Array(0) : new Uint8Array(readFileSync(path));
					if (
						bytes.byteLength !== manifest.size ||
						createHash("sha256").update(bytes).digest("hex") !== hash
					) {
						cleanupStaging(dir, hash);
						throw new HostCallError({
							code: "invalid",
							message: "Uploaded bytes do not match the declared hash",
						});
					}
					return { bytes, manifest };
				});
				yield* blobs.publish(bytes, manifest.mime).pipe(Effect.mapError(mapStoreErr));
				yield* attempt(() => {
					cleanupStaging(staging(), hash);
				});
				return { sha256: hash, stored: true, bytes: bytes.byteLength, mediaType: manifest.mime };
			}),
		"blob.get": ({ params }) =>
			Effect.gen(function* () {
				if (typeof params.threadId === "string")
					return yield* callThreadRunner(deps, params.threadId, "blob.read", params);
				const hash = yield* requireHash(params.hash ?? params.digest ?? params.sha256);
				const offset = typeof params.offset === "number" ? Math.max(0, params.offset) : 0;
				const total = yield* attempt(() => {
					const fd = openPrivateFileSync(
						join(blobs.rootDir, hash.slice(0, 2), hash),
						constants.O_RDONLY,
						blobs.rootDir,
					);
					try {
						return fstatSync(fd).size;
					} finally {
						closeSync(fd);
					}
				}).pipe(
					Effect.mapError(
						() => new HostCallError({ code: "not_found", message: `Blob ${hash} not found` }),
					),
				);
				const length =
					typeof params.length === "number" ? Math.max(0, params.length) : total - offset;
				const data = yield* blobs.readRange(hash, offset, length);
				return {
					sha256: hash,
					bytes: data.byteLength,
					size: total,
					...(blobs.stat(hash) ? { mediaType: blobs.stat(hash)?.mediaType } : {}),
					dataBase64Url: base64UrlEncode(data),
				};
			}),
	};
};

export const stageThreadUploads = (
	deps: Pick<SspDeps, "blobs">,
	threadDir: string,
	uploads: unknown,
) =>
	Effect.forEach(Array.isArray(uploads) ? uploads : [], (raw) =>
		Effect.gen(function* () {
			const upload = raw as Record<string, unknown>;
			const hash = yield* requireHash(upload.sha256 ?? upload.hash);
			return yield* attempt(() => {
				const source = join(deps.blobs.rootDir, hash.slice(0, 2), hash);
				const bytes = readFileSync(source);
				const tmp = ensurePrivateDirectorySync(join(threadDir, "tmp"), {
					stopAt: threadDir,
				}).canonicalPath;
				const uploadPath = join(tmp, `upload-${hash}`);
				writeFileSync(uploadPath, bytes, { mode: 0o600 });
				return {
					uploadPath,
					sha256: hash,
					bytes: bytes.byteLength,
					mediaType:
						typeof upload.mediaType === "string"
							? upload.mediaType
							: (deps.blobs.stat(hash)?.mediaType ?? "application/octet-stream"),
					...(typeof upload.name === "string" ? { name: upload.name } : {}),
				};
			}).pipe(
				Effect.mapError(
					() =>
						new HostCallError({
							code: "not_found",
							message: `Upload ${hash} has not been received`,
						}),
				),
			);
		}),
	);

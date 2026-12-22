import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
	applyExifOrientationRgba,
	type ExifOrientation,
	hasTransparentAlpha,
	orientedDimensions,
	parseExifOrientation,
} from "./image-exif.ts";
import {
	type ImageFitRequest,
	type ImageFitResult,
	ImageProcessor,
	ImageProcessorError,
	type ImageProcessorService,
} from "./types.ts";

export type ImageMediaType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";
export type TargetImageFormat = "png" | "jpeg" | "webp";

export interface ImageHeaderInfo {
	readonly mediaType: ImageMediaType;
	readonly width: number;
	readonly height: number;
	readonly orientation?: ExifOrientation;
}

interface PhotonImageHandle {
	free(): void;
	get_width(): number;
	get_height(): number;
	get_raw_pixels(): Uint8Array;
	get_bytes(): Uint8Array;
	get_bytes_jpeg(quality: number): Uint8Array;
	get_bytes_webp(): Uint8Array;
}

interface PhotonModuleApi {
	readonly PhotonImage: {
		new (raw_pixels: Uint8Array, width: number, height: number): PhotonImageHandle;
		new_from_byteslice(vec: Uint8Array): PhotonImageHandle;
	};
	readonly resize: (
		image: PhotonImageHandle,
		width: number,
		height: number,
		samplingFilter: number,
	) => PhotonImageHandle;
	readonly SamplingFilter: {
		readonly Lanczos3: number;
	};
	readonly initSync: (input: { readonly module: Uint8Array }) => unknown;
}

export const MAX_IMAGE_DIMENSION = 16_384;
export const MAX_IMAGE_PIXELS = 40_000_000;
export const IMAGE_PATCH_SIZE = 16;

export interface ExtendedImageFitRequest extends ImageFitRequest {
	readonly maxPatches?: number;
}

function estimateImagePatches(width: number, height: number): number {
	return Math.ceil(width / IMAGE_PATCH_SIZE) * Math.ceil(height / IMAGE_PATCH_SIZE);
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const JPEG_QUALITY_STEPS = [85, 80, 70, 60, 50, 40, 30, 20] as const;
const MAX_SHRINK_PASSES = 8;
const SHRINK_FACTOR = 0.75;

let loadedPhoton: PhotonModuleApi | undefined;
let photonLoadPromise: Promise<PhotonModuleApi> | undefined;

function readUint16BE(bytes: Uint8Array, offset: number): number {
	return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readUint16LE(bytes: Uint8Array, offset: number): number {
	return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readUint24LE(bytes: Uint8Array, offset: number): number {
	return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
	return (
		(((bytes[offset] ?? 0) << 24) |
			((bytes[offset + 1] ?? 0) << 16) |
			((bytes[offset + 2] ?? 0) << 8) |
			(bytes[offset + 3] ?? 0)) >>>
		0
	);
}

function readUint32LE(bytes: Uint8Array, offset: number): number {
	return (
		((bytes[offset] ?? 0) |
			((bytes[offset + 1] ?? 0) << 8) |
			((bytes[offset + 2] ?? 0) << 16) |
			((bytes[offset + 3] ?? 0) << 24)) >>>
		0
	);
}

function matchesAscii(bytes: Uint8Array, offset: number, ascii: string): boolean {
	if (offset + ascii.length > bytes.byteLength) return false;
	for (let i = 0; i < ascii.length; i++) {
		if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
	}
	return true;
}

function isPngSignature(bytes: Uint8Array): boolean {
	if (bytes.byteLength < PNG_SIGNATURE.length) return false;
	for (let i = 0; i < PNG_SIGNATURE.length; i++) {
		if (bytes[i] !== PNG_SIGNATURE[i]) return false;
	}
	return true;
}

function parsePngHeader(bytes: Uint8Array): ImageHeaderInfo {
	if (bytes.byteLength < 24) {
		throw new ImageProcessorError({
			code: "decode_failed",
			message: "Truncated PNG header.",
		});
	}
	const chunkLength = readUint32BE(bytes, 8);
	if (chunkLength < 13 || !matchesAscii(bytes, 12, "IHDR")) {
		throw new ImageProcessorError({
			code: "decode_failed",
			message: "Missing or invalid PNG IHDR chunk.",
		});
	}
	const width = readUint32BE(bytes, 16);
	const height = readUint32BE(bytes, 20);
	if (width === 0 || height === 0) {
		throw new ImageProcessorError({
			code: "decode_failed",
			message: "PNG image has zero dimensions.",
		});
	}
	return { mediaType: "image/png", width, height };
}

function parseGifHeader(bytes: Uint8Array): ImageHeaderInfo {
	if (bytes.byteLength < 10) {
		throw new ImageProcessorError({
			code: "decode_failed",
			message: "Truncated GIF header.",
		});
	}
	const width = readUint16LE(bytes, 6);
	const height = readUint16LE(bytes, 8);
	if (width === 0 || height === 0) {
		throw new ImageProcessorError({
			code: "decode_failed",
			message: "GIF image has zero dimensions.",
		});
	}
	return { mediaType: "image/gif", width, height };
}

function parseWebpHeader(bytes: Uint8Array): ImageHeaderInfo {
	if (bytes.byteLength < 16) {
		throw new ImageProcessorError({
			code: "decode_failed",
			message: "Truncated WebP header.",
		});
	}
	let width = 0;
	let height = 0;
	if (matchesAscii(bytes, 12, "VP8 ")) {
		if (bytes.byteLength < 30 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) {
			throw new ImageProcessorError({
				code: "decode_failed",
				message: "Corrupt WebP VP8 frame header.",
			});
		}
		width = readUint16LE(bytes, 26) & 0x3fff;
		height = readUint16LE(bytes, 28) & 0x3fff;
	} else if (matchesAscii(bytes, 12, "VP8L")) {
		if (bytes.byteLength < 25 || bytes[20] !== 0x2f) {
			throw new ImageProcessorError({
				code: "decode_failed",
				message: "Corrupt WebP VP8L bitstream header.",
			});
		}
		const bits = readUint32LE(bytes, 21);
		width = (bits & 0x3fff) + 1;
		height = ((bits >>> 14) & 0x3fff) + 1;
	} else if (matchesAscii(bytes, 12, "VP8X")) {
		if (bytes.byteLength < 30) {
			throw new ImageProcessorError({
				code: "decode_failed",
				message: "Truncated WebP VP8X header.",
			});
		}
		width = readUint24LE(bytes, 24) + 1;
		height = readUint24LE(bytes, 27) + 1;
	} else {
		throw new ImageProcessorError({
			code: "decode_failed",
			message: "Unrecognized WebP chunk header.",
		});
	}
	if (width === 0 || height === 0) {
		throw new ImageProcessorError({
			code: "decode_failed",
			message: "WebP image has zero dimensions.",
		});
	}
	return { mediaType: "image/webp", width, height };
}

function isJpegSofMarker(marker: number): boolean {
	return (
		(marker >= 0xc0 && marker <= 0xc3) ||
		(marker >= 0xc5 && marker <= 0xc7) ||
		(marker >= 0xc9 && marker <= 0xcb) ||
		(marker >= 0xcd && marker <= 0xcf)
	);
}

function parseJpegHeader(bytes: Uint8Array): ImageHeaderInfo {
	let offset = 2;
	while (offset < bytes.byteLength) {
		if (bytes[offset] !== 0xff) {
			throw new ImageProcessorError({
				code: "decode_failed",
				message: "Corrupt JPEG marker stream.",
			});
		}
		while (offset < bytes.byteLength && bytes[offset] === 0xff) {
			offset += 1;
		}
		if (offset >= bytes.byteLength) break;
		const marker = bytes[offset] ?? 0;
		offset += 1;
		if (marker === 0xd9 || marker === 0xda) {
			break;
		}
		if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
			continue;
		}
		if (offset + 2 > bytes.byteLength) {
			throw new ImageProcessorError({
				code: "decode_failed",
				message: "Truncated JPEG segment length.",
			});
		}
		const segmentLength = readUint16BE(bytes, offset);
		if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) {
			throw new ImageProcessorError({
				code: "decode_failed",
				message: "Invalid JPEG segment bounds.",
			});
		}
		if (isJpegSofMarker(marker)) {
			if (segmentLength < 7) {
				throw new ImageProcessorError({
					code: "decode_failed",
					message: "Truncated JPEG SOF frame header.",
				});
			}
			const height = readUint16BE(bytes, offset + 3);
			const width = readUint16BE(bytes, offset + 5);
			if (width === 0 || height === 0) {
				throw new ImageProcessorError({
					code: "decode_failed",
					message: "JPEG image has zero dimensions.",
				});
			}
			return { mediaType: "image/jpeg", width, height };
		}
		offset += segmentLength;
	}
	throw new ImageProcessorError({
		code: "decode_failed",
		message: "JPEG header missing start-of-frame marker.",
	});
}

export function inspectImageHeader(bytes: Uint8Array): ImageHeaderInfo {
	if (bytes.byteLength === 0) {
		throw new ImageProcessorError({
			code: "unsupported_format",
			message: "Image payload is empty.",
		});
	}
	if (isPngSignature(bytes)) {
		return parsePngHeader(bytes);
	}
	if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) {
		const raw = parseJpegHeader(bytes);
		const orientation = parseExifOrientation(bytes, "image/jpeg");
		const dims = orientedDimensions(raw.width, raw.height, orientation);
		return orientation > 1
			? { mediaType: raw.mediaType, width: dims.width, height: dims.height, orientation }
			: { mediaType: raw.mediaType, width: dims.width, height: dims.height };
	}
	if (matchesAscii(bytes, 0, "GIF87a") || matchesAscii(bytes, 0, "GIF89a")) {
		return parseGifHeader(bytes);
	}
	if (bytes.byteLength >= 12 && matchesAscii(bytes, 0, "RIFF") && matchesAscii(bytes, 8, "WEBP")) {
		const raw = parseWebpHeader(bytes);
		const orientation = parseExifOrientation(bytes, "image/webp");
		const dims = orientedDimensions(raw.width, raw.height, orientation);
		return orientation > 1
			? { mediaType: raw.mediaType, width: dims.width, height: dims.height, orientation }
			: { mediaType: raw.mediaType, width: dims.width, height: dims.height };
	}
	throw new ImageProcessorError({
		code: "unsupported_format",
		message: "Unsupported or unrecognized image format.",
	});
}

function mediaTypeForFormat(format: TargetImageFormat): ImageMediaType {
	if (format === "png") return "image/png";
	if (format === "jpeg") return "image/jpeg";
	return "image/webp";
}

function defaultTargetFormat(mediaType: ImageMediaType): TargetImageFormat {
	if (mediaType === "image/jpeg") return "jpeg";
	if (mediaType === "image/webp") return "webp";
	return "png";
}

function validatePositiveConstraint(value: number | undefined, label: string): void {
	if (value === undefined) return;
	if (!Number.isSafeInteger(value) || value < 1) {
		throw new ImageProcessorError({
			code: "invalid_dimensions",
			message: `${label} must be a positive integer.`,
		});
	}
}

function computeFittedDimensions(
	width: number,
	height: number,
	maxWidth?: number,
	maxHeight?: number,
	maxPatches?: number,
): { readonly width: number; readonly height: number } {
	let scale = 1;
	if (maxWidth !== undefined && width > maxWidth) {
		scale = Math.min(scale, maxWidth / width);
	}
	if (maxHeight !== undefined && height > maxHeight) {
		scale = Math.min(scale, maxHeight / height);
	}
	if (maxPatches !== undefined && estimateImagePatches(width, height) > maxPatches) {
		const targetPixels = maxPatches * IMAGE_PATCH_SIZE * IMAGE_PATCH_SIZE;
		scale = Math.min(scale, Math.sqrt(targetPixels / (width * height)));
	}
	if (scale >= 1) {
		return { width, height };
	}
	let nextWidth = Math.max(1, Math.round(width * scale));
	let nextHeight = Math.max(1, Math.round(height * scale));
	if (maxWidth !== undefined && nextWidth > maxWidth) {
		nextWidth = maxWidth;
	}
	if (maxHeight !== undefined && nextHeight > maxHeight) {
		nextHeight = maxHeight;
	}
	while (
		maxPatches !== undefined &&
		estimateImagePatches(nextWidth, nextHeight) > maxPatches &&
		(nextWidth > 1 || nextHeight > 1)
	) {
		if (nextWidth > 1) nextWidth = Math.max(1, Math.floor(nextWidth * 0.95));
		if (nextHeight > 1) nextHeight = Math.max(1, Math.floor(nextHeight * 0.95));
	}
	return { width: nextWidth, height: nextHeight };
}

async function loadPhotonModule(): Promise<PhotonModuleApi> {
	if (loadedPhoton !== undefined) {
		return loadedPhoton;
	}
	if (photonLoadPromise === undefined) {
		// invariant(W1/S4): dynamically load @silvia-odwyer/photon and its WASM bytes only when resize or transcode runs
		photonLoadPromise = (async () => {
			const mod = (await import("@silvia-odwyer/photon")) as unknown as PhotonModuleApi;
			const entryUrl = import.meta.resolve("@silvia-odwyer/photon");
			const wasmUrl = new URL("photon_rs_bg.wasm", entryUrl);
			const wasmBytes = new Uint8Array(await Bun.file(wasmUrl).arrayBuffer());
			mod.initSync({ module: wasmBytes });
			loadedPhoton = mod;
			return mod;
		})().catch((cause) => {
			photonLoadPromise = undefined;
			throw cause;
		});
	}
	return photonLoadPromise;
}

function encodeImage(
	image: PhotonImageHandle,
	format: TargetImageFormat,
	jpegQuality: number,
): Uint8Array {
	try {
		if (format === "png") {
			return image.get_bytes();
		}
		if (format === "jpeg") {
			return image.get_bytes_jpeg(jpegQuality);
		}
		return image.get_bytes_webp();
	} catch (cause) {
		throw new ImageProcessorError({
			code: "encode_failed",
			message: cause instanceof Error ? cause.message : String(cause),
		});
	}
}

function encodeWithinBudget(
	image: PhotonImageHandle,
	preferredFormat: TargetImageFormat,
	explicitPreference: boolean,
	maxBytes?: number,
	preserveAlpha = false,
): { readonly bytes: Uint8Array; readonly format: TargetImageFormat } {
	if (preferredFormat === "jpeg" && (!preserveAlpha || explicitPreference)) {
		let best = encodeImage(image, "jpeg", JPEG_QUALITY_STEPS[0]);
		if (maxBytes === undefined || best.byteLength <= maxBytes) {
			return { bytes: best, format: "jpeg" };
		}
		for (let i = 1; i < JPEG_QUALITY_STEPS.length; i++) {
			const quality = JPEG_QUALITY_STEPS[i] ?? 20;
			best = encodeImage(image, "jpeg", quality);
			if (best.byteLength <= maxBytes) {
				return { bytes: best, format: "jpeg" };
			}
		}
		return { bytes: best, format: "jpeg" };
	}

	const startFormat: TargetImageFormat =
		preserveAlpha && preferredFormat === "jpeg" ? "png" : preferredFormat;
	const initial = encodeImage(image, startFormat, JPEG_QUALITY_STEPS[0]);
	if (maxBytes === undefined || initial.byteLength <= maxBytes || explicitPreference) {
		return { bytes: initial, format: startFormat };
	}

	let smallest: { readonly bytes: Uint8Array; readonly format: TargetImageFormat } = {
		bytes: initial,
		format: startFormat,
	};

	if (startFormat !== "webp") {
		const webpBytes = encodeImage(image, "webp", JPEG_QUALITY_STEPS[0]);
		if (webpBytes.byteLength < smallest.bytes.byteLength) {
			smallest = { bytes: webpBytes, format: "webp" };
		}
		if (webpBytes.byteLength <= maxBytes) {
			return smallest;
		}
	}

	if (!preserveAlpha) {
		for (const quality of JPEG_QUALITY_STEPS) {
			const jpegBytes = encodeImage(image, "jpeg", quality);
			if (jpegBytes.byteLength < smallest.bytes.byteLength) {
				smallest = { bytes: jpegBytes, format: "jpeg" };
			}
			if (jpegBytes.byteLength <= maxBytes) {
				return smallest;
			}
		}
	}

	return smallest;
}

function assertSafeImageDimensions(header: ImageHeaderInfo): void {
	if (header.width > MAX_IMAGE_DIMENSION || header.height > MAX_IMAGE_DIMENSION) {
		throw new ImageProcessorError({
			code: "too_large",
			message: `Image dimensions ${header.width}x${header.height} exceed maximum allowed dimension of ${MAX_IMAGE_DIMENSION}px.`,
		});
	}
	const pixels = header.width * header.height;
	if (!Number.isSafeInteger(pixels) || pixels > MAX_IMAGE_PIXELS) {
		throw new ImageProcessorError({
			code: "too_large",
			message: `Image pixel count (${pixels}) exceeds maximum allowed ceiling of ${MAX_IMAGE_PIXELS} pixels.`,
		});
	}
}

function transformWithPhoton(
	photon: PhotonModuleApi,
	request: ExtendedImageFitRequest,
	header: ImageHeaderInfo,
): ImageFitResult {
	assertSafeImageDimensions(header);
	let decoded: PhotonImageHandle;
	try {
		decoded = photon.PhotonImage.new_from_byteslice(request.bytes);
	} catch (cause) {
		throw new ImageProcessorError({
			code: "decode_failed",
			message: cause instanceof Error ? cause.message : String(cause),
		});
	}

	const orientation = header.orientation ?? 1;
	let source = decoded;
	if (orientation !== 1) {
		try {
			const rotated = applyExifOrientationRgba(
				decoded.get_raw_pixels(),
				decoded.get_width(),
				decoded.get_height(),
				orientation,
			);
			source = new photon.PhotonImage(rotated.pixels, rotated.width, rotated.height);
		} finally {
			decoded.free();
		}
	}

	const rawPixels = source.get_raw_pixels();
	const preserveAlpha = hasTransparentAlpha(rawPixels);
	const sourceWidth = source.get_width();
	const sourceHeight = source.get_height();
	const targetFormat = request.preferFormat ?? defaultTargetFormat(header.mediaType);
	const explicitPreference = request.preferFormat !== undefined;
	const initialDims = computeFittedDimensions(
		sourceWidth,
		sourceHeight,
		request.maxWidth,
		request.maxHeight,
		request.maxPatches,
	);

	let currentWidth = initialDims.width;
	let currentHeight = initialDims.height;

	// invariant(W1/S4): release every PhotonImage WASM allocation deterministically across resize and error paths
	try {
		for (let pass = 0; pass <= MAX_SHRINK_PASSES; pass++) {
			const needsResize = currentWidth !== sourceWidth || currentHeight !== sourceHeight;
			let working: PhotonImageHandle = source;
			let ownsWorking = false;
			if (needsResize) {
				working = photon.resize(
					source,
					currentWidth,
					currentHeight,
					photon.SamplingFilter.Lanczos3,
				);
				ownsWorking = true;
			}
			try {
				const encoded = encodeWithinBudget(
					working,
					targetFormat,
					explicitPreference,
					request.maxBytes,
					preserveAlpha,
				);
				if (request.maxBytes === undefined || encoded.bytes.byteLength <= request.maxBytes) {
					return {
						bytes: encoded.bytes,
						mediaType: mediaTypeForFormat(encoded.format),
						width: working.get_width(),
						height: working.get_height(),
						resized: true,
						originalBytes: request.bytes.byteLength,
					};
				}
			} finally {
				if (ownsWorking) {
					working.free();
				}
			}

			const nextWidth = Math.max(1, Math.floor(currentWidth * SHRINK_FACTOR));
			const nextHeight = Math.max(1, Math.floor(currentHeight * SHRINK_FACTOR));
			if (nextWidth === currentWidth && nextHeight === currentHeight) {
				break;
			}
			currentWidth = nextWidth;
			currentHeight = nextHeight;
		}
	} finally {
		source.free();
	}

	throw new ImageProcessorError({
		code: "too_large",
		message: `Unable to fit image within ${String(request.maxBytes)} bytes.`,
	});
}

export function isPhotonModuleLoaded(): boolean {
	return loadedPhoton !== undefined;
}

export function makeImageProcessor(): Effect.Effect<ImageProcessorService> {
	return Effect.succeed({
		inspect: (bytes) =>
			Effect.try({
				try: () => inspectImageHeader(bytes),
				catch: (cause) =>
					cause instanceof ImageProcessorError
						? cause
						: new ImageProcessorError({
								code: "decode_failed",
								message: cause instanceof Error ? cause.message : String(cause),
							}),
			}),
		fit: (request: ExtendedImageFitRequest) =>
			Effect.gen(function* () {
				const header = yield* Effect.try({
					try: () => {
						validatePositiveConstraint(request.maxWidth, "maxWidth");
						validatePositiveConstraint(request.maxHeight, "maxHeight");
						validatePositiveConstraint(request.maxBytes, "maxBytes");
						validatePositiveConstraint(request.maxPatches, "maxPatches");
						const parsed = inspectImageHeader(request.bytes);
						// invariant(W1/S4): enforce dimension and pixel-count ceilings before loading or decoding in Photon WASM
						assertSafeImageDimensions(parsed);
						return parsed;
					},
					catch: (cause) =>
						cause instanceof ImageProcessorError
							? cause
							: new ImageProcessorError({
									code: "decode_failed",
									message: cause instanceof Error ? cause.message : String(cause),
								}),
				});

				const fitsWidth = request.maxWidth === undefined || header.width <= request.maxWidth;
				const fitsHeight = request.maxHeight === undefined || header.height <= request.maxHeight;
				const fitsPatches =
					request.maxPatches === undefined ||
					estimateImagePatches(header.width, header.height) <= request.maxPatches;
				const fitsBytes =
					request.maxBytes === undefined || request.bytes.byteLength <= request.maxBytes;
				const matchesFormat =
					request.preferFormat === undefined ||
					mediaTypeForFormat(request.preferFormat) === header.mediaType;
				const needsOrientation = (header.orientation ?? 1) !== 1;

				if (
					fitsWidth &&
					fitsHeight &&
					fitsPatches &&
					fitsBytes &&
					matchesFormat &&
					!needsOrientation
				) {
					return {
						bytes: request.bytes,
						mediaType: header.mediaType,
						width: header.width,
						height: header.height,
						resized: false,
						originalBytes: request.bytes.byteLength,
					};
				}

				const photon = yield* Effect.tryPromise({
					try: () => loadPhotonModule(),
					catch: (cause) =>
						cause instanceof ImageProcessorError
							? cause
							: new ImageProcessorError({
									code: "decode_failed",
									message: cause instanceof Error ? cause.message : String(cause),
								}),
				});

				return yield* Effect.try({
					try: () => transformWithPhoton(photon, request, header),
					catch: (cause) =>
						cause instanceof ImageProcessorError
							? cause
							: new ImageProcessorError({
									code: "encode_failed",
									message: cause instanceof Error ? cause.message : String(cause),
								}),
				});
			}),
		isPhotonLoaded: () => Effect.sync(() => loadedPhoton !== undefined),
	});
}

export const ImageProcessorLive: Layer.Layer<ImageProcessor> = Layer.effect(
	ImageProcessor,
	makeImageProcessor(),
);

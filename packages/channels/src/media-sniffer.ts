const MP4_BRANDS = new Set<string>([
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
]);

const STILL_IMAGE_FTYP_BRANDS = new Set<string>([
	"heic",
	"heix",
	"hevc",
	"hevx",
	"mif1",
	"msf1",
	"avif",
	"avis",
]);

const AUDIO_MP4_BRANDS = new Set<string>(["M4A ", "M4B ", "M4P "]);

function bytesMatch(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
	if (bytes.length < offset + expected.length) return false;
	for (let i = 0; i < expected.length; i++) {
		if (bytes[offset + i] !== expected[i]) return false;
	}
	return true;
}

function asciiAt(bytes: Uint8Array, offset: number, length: number): string {
	if (offset < 0 || offset + length > bytes.length) return "";
	let out = "";
	for (let i = 0; i < length; i++) {
		out += String.fromCharCode(bytes[offset + i] ?? 0);
	}
	return out;
}

function readU32Be(bytes: Uint8Array, offset: number): number {
	return (
		(((bytes[offset] ?? 0) << 24) |
			((bytes[offset + 1] ?? 0) << 16) |
			((bytes[offset + 2] ?? 0) << 8) |
			(bytes[offset + 3] ?? 0)) >>>
		0
	);
}

function sniffFtypMimeType(bytes: Uint8Array): string {
	if (bytes.length < 12) return "application/octet-stream";
	const boxSize = readU32Be(bytes, 0);
	if (boxSize !== 0 && boxSize < 12) return "application/octet-stream";
	const boxEnd = boxSize === 0 ? bytes.length : Math.min(bytes.length, boxSize);
	const majorBrand = asciiAt(bytes, 8, 4);
	if (STILL_IMAGE_FTYP_BRANDS.has(majorBrand)) {
		return majorBrand === "avif" || majorBrand === "avis" ? "image/avif" : "image/heic";
	}
	if (AUDIO_MP4_BRANDS.has(majorBrand)) return "audio/mp4";
	if (majorBrand === "qt  ") return "video/quicktime";
	if (MP4_BRANDS.has(majorBrand)) return "video/mp4";

	for (let off = 16; off + 4 <= boxEnd; off += 4) {
		const compat = asciiAt(bytes, off, 4);
		if (AUDIO_MP4_BRANDS.has(compat)) return "audio/mp4";
		if (MP4_BRANDS.has(compat)) return "video/mp4";
		if (compat === "qt  ") return "video/quicktime";
	}
	return "application/octet-stream";
}

function readEbmlVint(
	bytes: Uint8Array,
	offset: number,
	keepMarker: boolean,
): { readonly value: number; readonly length: number } | undefined {
	if (offset >= bytes.length) return undefined;
	const first = bytes[offset] ?? 0;
	if (first === 0) return undefined;
	let width = 1;
	let mask = 0x80;
	while (width <= 8 && (first & mask) === 0) {
		width++;
		mask >>= 1;
	}
	if (width > 8 || offset + width > bytes.length) return undefined;
	let value = keepMarker ? first : first & (mask - 1);
	for (let i = 1; i < width; i++) {
		value = value * 256 + (bytes[offset + i] ?? 0);
	}
	return { value, length: width };
}

function sniffEbmlMimeType(bytes: Uint8Array): string {
	const headerSize = readEbmlVint(bytes, 4, false);
	if (!headerSize) return "application/octet-stream";
	const bodyStart = 4 + headerSize.length;
	const bodyEnd = Math.min(bytes.length, bodyStart + Math.min(headerSize.value, 512));
	let cursor = bodyStart;
	while (cursor < bodyEnd) {
		const elemId = readEbmlVint(bytes, cursor, true);
		if (!elemId) break;
		cursor += elemId.length;
		const elemSize = readEbmlVint(bytes, cursor, false);
		if (!elemSize) break;
		cursor += elemSize.length;
		if (cursor + elemSize.value > bodyEnd) break;
		if (elemId.value === 0x4282) {
			const docType = asciiAt(bytes, cursor, elemSize.value).replace(/\0+$/u, "");
			return docType === "webm" ? "video/webm" : "application/octet-stream";
		}
		cursor += elemSize.value;
	}
	return "application/octet-stream";
}

export function sniffMediaMimeType(bytes: Uint8Array): string {
	if (bytesMatch(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
	if (bytesMatch(bytes, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
	if (
		bytesMatch(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
		bytesMatch(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
	) {
		return "image/gif";
	}
	if (
		bytesMatch(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
		bytesMatch(bytes, 8, [0x57, 0x45, 0x42, 0x50])
	) {
		return "image/webp";
	}
	if (bytesMatch(bytes, 0, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
	if (bytesMatch(bytes, 0, [0x4f, 0x67, 0x67, 0x53])) return "audio/ogg";
	if (
		bytesMatch(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
		bytesMatch(bytes, 8, [0x57, 0x41, 0x56, 0x45])
	) {
		return "audio/wav";
	}
	if (
		bytesMatch(bytes, 0, [0x49, 0x44, 0x33]) ||
		(bytes.length >= 2 && bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)
	) {
		return "audio/mpeg";
	}
	if (bytesMatch(bytes, 4, [0x66, 0x74, 0x79, 0x70])) {
		return sniffFtypMimeType(bytes);
	}
	if (bytesMatch(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3])) {
		return sniffEbmlMimeType(bytes);
	}
	if (bytesMatch(bytes, 0, [0x50, 0x4b, 0x03, 0x04])) return "application/zip";
	return "application/octet-stream";
}

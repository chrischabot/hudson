export type ExifOrientation = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;

function readU16(bytes: Uint8Array, offset: number, littleEndian: boolean): number {
	const b0 = bytes[offset] ?? 0;
	const b1 = bytes[offset + 1] ?? 0;
	return littleEndian ? b0 | (b1 << 8) : (b0 << 8) | b1;
}

function readU32(bytes: Uint8Array, offset: number, littleEndian: boolean): number {
	const b0 = bytes[offset] ?? 0;
	const b1 = bytes[offset + 1] ?? 0;
	const b2 = bytes[offset + 2] ?? 0;
	const b3 = bytes[offset + 3] ?? 0;
	return littleEndian
		? (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0
		: ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
}

function parseTiffOrientation(bytes: Uint8Array, tiffStart: number): ExifOrientation {
	if (tiffStart + 8 > bytes.byteLength) return 1;
	const b0 = bytes[tiffStart];
	const b1 = bytes[tiffStart + 1];
	const littleEndian = b0 === 0x49 && b1 === 0x49;
	const bigEndian = b0 === 0x4d && b1 === 0x4d;
	if (!littleEndian && !bigEndian) return 1;
	if (readU16(bytes, tiffStart + 2, littleEndian) !== 0x002a) return 1;
	const ifd0Offset = readU32(bytes, tiffStart + 4, littleEndian);
	const ifd0 = tiffStart + ifd0Offset;
	if (ifd0 + 2 > bytes.byteLength) return 1;
	const count = readU16(bytes, ifd0, littleEndian);
	for (let i = 0; i < count; i++) {
		const entry = ifd0 + 2 + i * 12;
		if (entry + 12 > bytes.byteLength) break;
		const tag = readU16(bytes, entry, littleEndian);
		if (tag !== 0x0112) continue;
		const type = readU16(bytes, entry + 2, littleEndian);
		const valueCount = readU32(bytes, entry + 4, littleEndian);
		if (type !== 3 || valueCount < 1) return 1;
		const value = readU16(bytes, entry + 8, littleEndian);
		if (value >= 1 && value <= 8) return value as ExifOrientation;
		return 1;
	}
	return 1;
}

function matchesBytes(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
	if (offset + expected.length > bytes.byteLength) return false;
	for (let i = 0; i < expected.length; i++) {
		if (bytes[offset + i] !== expected[i]) return false;
	}
	return true;
}

export function parseExifOrientation(bytes: Uint8Array, mediaType: string): ExifOrientation {
	if (mediaType === "image/jpeg") {
		let offset = 2;
		while (offset + 4 <= bytes.byteLength) {
			if (bytes[offset] !== 0xff) break;
			while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;
			if (offset >= bytes.byteLength) break;
			const marker = bytes[offset] ?? 0;
			offset += 1;
			if (marker === 0xd9 || marker === 0xda) break;
			if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
			if (offset + 2 > bytes.byteLength) break;
			const len = readU16(bytes, offset, false);
			if (len < 2 || offset + len > bytes.byteLength) break;
			if (
				marker === 0xe1 &&
				len >= 14 &&
				matchesBytes(bytes, offset + 2, [0x45, 0x78, 0x69, 0x66, 0x00, 0x00])
			) {
				return parseTiffOrientation(bytes, offset + 8);
			}
			offset += len;
		}
		return 1;
	}
	if (mediaType === "image/webp" && bytes.byteLength >= 12) {
		let offset = 12;
		while (offset + 8 <= bytes.byteLength) {
			const chunkSize = readU32(bytes, offset + 4, true);
			if (matchesBytes(bytes, offset, [0x45, 0x58, 0x49, 0x46])) {
				const dataStart = offset + 8;
				const tiffStart = matchesBytes(bytes, dataStart, [0x45, 0x78, 0x69, 0x66, 0x00, 0x00])
					? dataStart + 6
					: dataStart;
				return parseTiffOrientation(bytes, tiffStart);
			}
			const padded = chunkSize + (chunkSize % 2);
			offset += 8 + padded;
		}
	}
	return 1;
}

export function orientedDimensions(
	width: number,
	height: number,
	orientation: ExifOrientation,
): { readonly width: number; readonly height: number } {
	return orientation >= 5 ? { width: height, height: width } : { width, height };
}

export function applyExifOrientationRgba(
	pixels: Uint8Array,
	width: number,
	height: number,
	orientation: ExifOrientation,
): { readonly pixels: Uint8Array; readonly width: number; readonly height: number } {
	if (orientation === 1) return { pixels, width, height };
	const outDims = orientedDimensions(width, height, orientation);
	const out = new Uint8Array(pixels.byteLength);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			let nx = x;
			let ny = y;
			switch (orientation) {
				case 2:
					nx = width - 1 - x;
					break;
				case 3:
					nx = width - 1 - x;
					ny = height - 1 - y;
					break;
				case 4:
					ny = height - 1 - y;
					break;
				case 5:
					nx = y;
					ny = x;
					break;
				case 6:
					nx = height - 1 - y;
					ny = x;
					break;
				case 7:
					nx = height - 1 - y;
					ny = width - 1 - x;
					break;
				case 8:
					nx = y;
					ny = width - 1 - x;
					break;
			}
			const srcIdx = (y * width + x) * 4;
			const dstIdx = (ny * outDims.width + nx) * 4;
			out[dstIdx] = pixels[srcIdx] ?? 0;
			out[dstIdx + 1] = pixels[srcIdx + 1] ?? 0;
			out[dstIdx + 2] = pixels[srcIdx + 2] ?? 0;
			out[dstIdx + 3] = pixels[srcIdx + 3] ?? 255;
		}
	}
	return { pixels: out, width: outDims.width, height: outDims.height };
}

export function hasTransparentAlpha(rgbaPixels: Uint8Array): boolean {
	for (let i = 3; i < rgbaPixels.byteLength; i += 4) {
		if ((rgbaPixels[i] ?? 255) < 255) return true;
	}
	return false;
}

import { base64UrlDecode } from "@hudson/protocol/encoding";

const PRIVATE_TAGS = new Set([0x8825, 0x013b, 0x010e, 0x9286, 0x9c9b, 0x9c9d, 0xa430, 0xa431]);
const PRIVATE_WORDS = /GPS|creator|Location|Author|SerialNumber|OwnerName/iu;
const PNG_WORDS =
	/^(?:author|comment|description|location|creator|xml:com\.adobe\.xmp|raw profile)/iu;
const EMBEDDED = /data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/=]+)/gu;
const latin = (bytes: Uint8Array) => new TextDecoder("latin1").decode(bytes);

function exifIsPrivate(tiff: Uint8Array): boolean {
	if (tiff.byteLength < 14) return false;
	const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
	const little = view.getUint16(0) === 0x4949;
	const queue = [view.getUint32(4, little)];
	for (let seen = 0; queue.length > 0 && seen < 8; seen += 1) {
		const at = queue.shift() ?? 0;
		if (at + 2 > tiff.byteLength) continue;
		const count = view.getUint16(at, little);
		for (let i = 0; i < count; i += 1) {
			const entry = at + 2 + i * 12;
			if (entry + 12 > tiff.byteLength) break;
			const tag = view.getUint16(entry, little);
			if (PRIVATE_TAGS.has(tag)) return true;
			if (tag === 0x8769) queue.push(view.getUint32(entry + 8, little));
		}
	}
	return false;
}

function jpegIsPrivate(bytes: Uint8Array): boolean {
	for (let at = 2; at + 4 <= bytes.byteLength && bytes[at] === 0xff; ) {
		const marker = bytes[at + 1] ?? 0;
		if (marker === 0xda || marker === 0xd9) return false;
		const end = at + 2 + (((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0));
		const body = bytes.subarray(at + 4, end);
		const name = latin(body.subarray(0, 32));
		if (marker === 0xe1 && name.startsWith("Exif\0\0") && exifIsPrivate(body.slice(6))) return true;
		if (
			marker === 0xe1 &&
			name.startsWith("http://ns.adobe.com") &&
			PRIVATE_WORDS.test(latin(body))
		)
			return true;
		if (marker === 0xfe && body.byteLength > 0) return true;
		at = end;
	}
	return false;
}

function pngIsPrivate(bytes: Uint8Array): boolean {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	for (let at = 8; at + 12 <= bytes.byteLength; ) {
		const length = view.getUint32(at);
		const kind = latin(bytes.subarray(at + 4, at + 8));
		const body = bytes.subarray(at + 8, at + 8 + length);
		if (kind === "eXIf" && exifIsPrivate(body.slice())) return true;
		if (/^[tiz]TXt$/u.test(kind) && PNG_WORDS.test(latin(body.subarray(0, 40)))) return true;
		at += 12 + length;
	}
	return false;
}

function webpIsPrivate(bytes: Uint8Array): boolean {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	for (let at = 12; at + 8 <= bytes.byteLength; ) {
		const length = view.getUint32(at + 4, true);
		const kind = latin(bytes.subarray(at, at + 4));
		const body = bytes.subarray(at + 8, at + 8 + length);
		if (kind === "EXIF")
			return exifIsPrivate(body.slice(latin(body.subarray(0, 6)) === "Exif\0\0" ? 6 : 0));
		if (kind === "XMP " && PRIVATE_WORDS.test(latin(body))) return true;
		at += 8 + length + (length % 2);
	}
	return false;
}

const pictureIsPrivate = (bytes: Uint8Array): boolean =>
	bytes[0] === 0xff && bytes[1] === 0xd8
		? jpegIsPrivate(bytes)
		: bytes[0] === 0x89 && bytes[1] === 0x50
			? pngIsPrivate(bytes)
			: latin(bytes.subarray(0, 4)) === "RIFF" && webpIsPrivate(bytes);

// invariant(mission-control-05): a picture can carry where it was taken and who took it without showing either. A page is looked through, pictures inside it included, before anybody else gets it.
export const holdsHiddenDetails = (bytes: Uint8Array, mediaType: string): boolean =>
	mediaType.startsWith("text/")
		? [...new TextDecoder().decode(bytes).matchAll(EMBEDDED)].some(([, data = ""]) => {
				try {
					return pictureIsPrivate(
						base64UrlDecode(data.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "")),
					);
				} catch {
					return true;
				}
			})
		: pictureIsPrivate(bytes);

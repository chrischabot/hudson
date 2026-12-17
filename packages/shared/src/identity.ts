import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { createDeterministicRandom, Timing } from "./timing.ts";

const MAX_TIME_48 = 2 ** 48 - 1;
const MASK_74 = (1n << 74n) - 1n;
const MASK_62 = (1n << 62n) - 1n;
const MASK_80 = (1n << 80n) - 1n;
const WEBCRYPTO_CHUNK_LIMIT = 65_536;
const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const CROCKFORD_ULID = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

const textEncoder = new TextEncoder();

export class MalformedUnicodeError extends Data.TaggedError("MalformedUnicodeError")<{
	readonly segmentIndex: number;
	readonly message: string;
}> {}

export type RandomBytesSource = (length: number) => Uint8Array<ArrayBuffer>;

function isWellFormedUtf16(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
			if (next < 0xdc00 || next > 0xdfff) return false;
			i += 1;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return false;
		}
	}
	return true;
}

export function webCryptoRandomBytes(length: number): Uint8Array<ArrayBuffer> {
	if (!Number.isSafeInteger(length) || length < 0) {
		throw new RangeError("invalid random byte length");
	}
	const out = new Uint8Array(new ArrayBuffer(length));
	for (let offset = 0; offset < length; offset += WEBCRYPTO_CHUNK_LIMIT) {
		const end = Math.min(length, offset + WEBCRYPTO_CHUNK_LIMIT);
		crypto.getRandomValues(out.subarray(offset, end));
	}
	return out;
}

export function deterministicRandomBytes(seed: number): RandomBytesSource {
	const next = createDeterministicRandom(seed);
	return (length: number): Uint8Array<ArrayBuffer> => {
		if (!Number.isSafeInteger(length) || length < 0) {
			throw new RangeError("invalid random byte length");
		}
		const out = new Uint8Array(new ArrayBuffer(length));
		let offset = 0;
		while (offset < length) {
			const word = Math.floor(next() * 0x1_0000_0000) >>> 0;
			if (offset < length) out[offset++] = (word >>> 24) & 0xff;
			if (offset < length) out[offset++] = (word >>> 16) & 0xff;
			if (offset < length) out[offset++] = (word >>> 8) & 0xff;
			if (offset < length) out[offset++] = word & 0xff;
		}
		return out;
	};
}

function toArrayBufferView(input: Uint8Array | string): Uint8Array<ArrayBuffer> {
	if (typeof input === "string") {
		const encoded = textEncoder.encode(input);
		const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength));
		copy.set(encoded);
		return copy;
	}
	if (input.buffer instanceof ArrayBuffer) {
		return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
	}
	const copy = new Uint8Array(new ArrayBuffer(input.byteLength));
	copy.set(input);
	return copy;
}

export function bytesToHex(bytes: Uint8Array): string {
	let hex = "";
	for (let i = 0; i < bytes.length; i++) {
		hex += (bytes[i] ?? 0).toString(16).padStart(2, "0");
	}
	return hex;
}

export function sha256Bytes(input: Uint8Array | string): Effect.Effect<Uint8Array<ArrayBuffer>> {
	return Effect.promise(async () => {
		const view = toArrayBufferView(input);
		const digest = await crypto.subtle.digest("SHA-256", view);
		return new Uint8Array(digest);
	});
}

export function sha256Hex(input: Uint8Array | string): Effect.Effect<string> {
	return sha256Bytes(input).pipe(Effect.map(bytesToHex));
}

function encodeLengthPrefixed(segments: readonly string[]): Uint8Array<ArrayBuffer> {
	const encodedSegments: Uint8Array[] = [];
	let totalBytes = 0;
	for (const segment of segments) {
		const bytes = textEncoder.encode(segment);
		encodedSegments.push(bytes);
		totalBytes += 4 + bytes.byteLength;
	}
	const buffer = new ArrayBuffer(totalBytes);
	const out = new Uint8Array(buffer);
	const view = new DataView(buffer);
	let offset = 0;
	for (const segment of encodedSegments) {
		view.setUint32(offset, segment.byteLength, false);
		offset += 4;
		out.set(segment, offset);
		offset += segment.byteLength;
	}
	return out;
}

export function deriveEffectKeyDigest(
	domain: string,
	...parts: readonly string[]
): Effect.Effect<Uint8Array<ArrayBuffer>, MalformedUnicodeError> {
	return Effect.suspend(() => {
		if (domain.length === 0) {
			throw new RangeError("effect key domain must be non-empty");
		}
		const segments = [domain, ...parts];
		for (let i = 0; i < segments.length; i++) {
			const seg = segments[i];
			if (seg !== undefined && !isWellFormedUtf16(seg)) {
				return Effect.fail(
					new MalformedUnicodeError({
						segmentIndex: i,
						message: `effect key segment ${i} contains unpaired UTF-16 surrogate`,
					}),
				);
			}
		}
		const payload = encodeLengthPrefixed(segments);
		return sha256Bytes(payload);
	});
}

export function deriveEffectKey(
	domain: string,
	...parts: readonly string[]
): Effect.Effect<string, MalformedUnicodeError> {
	return deriveEffectKeyDigest(domain, ...parts).pipe(Effect.map(bytesToHex));
}

function bigEndianBytes(bytes: Uint8Array): bigint {
	let value = 0n;
	for (let i = 0; i < bytes.length; i++) {
		value = (value << 8n) | BigInt(bytes[i] ?? 0);
	}
	return value;
}

function validateTime48(timestampMs: number): bigint {
	if (!Number.isSafeInteger(timestampMs) || timestampMs < 0 || timestampMs > MAX_TIME_48) {
		throw new RangeError("UUIDv7 timestamp outside 48-bit millisecond range");
	}
	return BigInt(timestampMs);
}

export function formatUuidv7(timestampMs: bigint, rand74: bigint): string {
	if (timestampMs < 0n || timestampMs > BigInt(MAX_TIME_48)) {
		throw new RangeError("UUIDv7 timestamp outside 48-bit millisecond range");
	}
	const maskedRand = rand74 & MASK_74;
	const randA = maskedRand >> 62n;
	const randB = maskedRand & MASK_62;
	// invariant(RFC 9562 §5.7): 48-bit unix_ts_ms | 4-bit ver(7) | 12-bit rand_a | 2-bit var(10) | 62-bit rand_b
	const value = (timestampMs << 80n) | (7n << 76n) | (randA << 64n) | (2n << 62n) | randB;
	const hex = value.toString(16).padStart(32, "0");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isUuidv7(value: string): boolean {
	return UUIDV7_RE.test(value);
}

export function uuidv7TimestampMs(uuid: string): number {
	if (!UUIDV7_RE.test(uuid)) {
		throw new RangeError("invalid RFC 9562 UUIDv7 string");
	}
	const hex48 = uuid.slice(0, 8) + uuid.slice(9, 13);
	return Number.parseInt(hex48, 16);
}

export function deriveUuidv7ForCause(
	timestampMs: number,
	domain: string,
	...parts: readonly string[]
): Effect.Effect<string, MalformedUnicodeError> {
	return Effect.gen(function* () {
		const time = validateTime48(timestampMs);
		const digest = yield* deriveEffectKeyDigest(domain, ...parts);
		const rand74 = bigEndianBytes(digest.subarray(0, 10)) >> 6n;
		return formatUuidv7(time, rand74);
	});
}

export function createUuidv7Generator(
	nowMs: () => number,
	getRandomBytes: RandomBytesSource = webCryptoRandomBytes,
): () => string {
	let highTime = -1;
	let rand74 = 0n;

	return (): string => {
		const now = nowMs();
		if (!Number.isSafeInteger(now) || now < 0 || now > MAX_TIME_48) {
			throw new RangeError("UUIDv7 clock outside 48-bit millisecond range");
		}
		if (now > highTime) {
			highTime = now;
			const bytes = getRandomBytes(10);
			rand74 = bigEndianBytes(bytes) & MASK_74;
		} else {
			rand74 += 1n;
			if (rand74 > MASK_74) {
				if (highTime >= MAX_TIME_48) {
					throw new RangeError("UUIDv7 monotonic sequence exhausted");
				}
				highTime += 1;
				rand74 = 0n;
			}
		}
		return formatUuidv7(BigInt(highTime), rand74);
	};
}

function validateUlidTime48(timestampMs: number): number {
	if (!Number.isFinite(timestampMs) || timestampMs < 0 || timestampMs > MAX_TIME_48) {
		throw new RangeError("ULID timestamp outside 48-bit millisecond range");
	}
	return Math.floor(timestampMs);
}

export function encodeUlidAt(
	timestampMs: number,
	entropy?: Uint8Array,
	getRandomBytes: RandomBytesSource = webCryptoRandomBytes,
): string {
	let time = validateUlidTime48(timestampMs);
	const timeChars = new Array<string>(10);
	for (let i = 9; i >= 0; i--) {
		timeChars[i] = CROCKFORD_ULID[time % 32] ?? "0";
		time = Math.floor(time / 32);
	}
	const rand = entropy && entropy.length >= 16 ? entropy : getRandomBytes(16);
	const randChars = new Array<string>(16);
	for (let i = 0; i < 16; i++) {
		randChars[i] = CROCKFORD_ULID[(rand[i] ?? 0) & 31] ?? "0";
	}
	return `${timeChars.join("")}${randChars.join("")}`;
}

function formatUlidFromParts(timestampMs: number, rand80: bigint): string {
	let time = validateUlidTime48(timestampMs);
	const timeChars = new Array<string>(10);
	for (let i = 9; i >= 0; i--) {
		timeChars[i] = CROCKFORD_ULID[time % 32] ?? "0";
		time = Math.floor(time / 32);
	}
	let rand = rand80 & MASK_80;
	const randChars = new Array<string>(16);
	for (let i = 15; i >= 0; i--) {
		randChars[i] = CROCKFORD_ULID[Number(rand & 31n)] ?? "0";
		rand >>= 5n;
	}
	return `${timeChars.join("")}${randChars.join("")}`;
}

export function encodeUlidFromParts(timestampMs: number, rand80: Uint8Array | bigint): string {
	if (typeof rand80 === "bigint") {
		return formatUlidFromParts(timestampMs, rand80);
	}
	if (rand80.length < 10) {
		throw new RangeError("ULID random payload requires at least 10 bytes");
	}
	return formatUlidFromParts(timestampMs, bigEndianBytes(rand80.subarray(0, 10)));
}

export function encodeUlidFromBytes(bytes: Uint8Array): string {
	const chars = new Array<string>(26);
	let bitBuffer = 0;
	let bitCount = 0;
	let outIdx = 0;
	const firstByte = (bytes[0] ?? 0) & 0x7f;
	for (let i = 0; i < 16 && outIdx < 26; i++) {
		const b = i === 0 ? firstByte : (bytes[i] ?? 0);
		bitBuffer = (bitBuffer << 8) | b;
		bitCount += 8;
		while (bitCount >= 5 && outIdx < 26) {
			bitCount -= 5;
			const idx = (bitBuffer >>> bitCount) & 31;
			chars[outIdx++] = CROCKFORD_ULID[idx] ?? "0";
		}
	}
	while (outIdx < 26) {
		chars[outIdx++] = "0";
	}
	if ((chars[0] ?? "0") > "7") {
		chars[0] = CROCKFORD_ULID[(firstByte & 7) % 8] ?? "0";
	}
	return chars.join("");
}

export function encodeUlidFromDigest(digest: Uint8Array): string {
	let chars = CROCKFORD_ULID[(digest[0] ?? 0) & 7] ?? "0";
	for (let i = 1; i < 26; i++) {
		chars += CROCKFORD_ULID[(digest[i] ?? 0) & 31] ?? "0";
	}
	return chars;
}

export function ulidFromUuid(uuid: string): string {
	let value = BigInt(`0x${uuid.replaceAll("-", "")}`);
	let out = "";
	for (let i = 0; i < 26; i++) {
		out = (CROCKFORD_ULID[Number(value & 31n)] ?? "0") + out;
		value >>= 5n;
	}
	return out;
}

export function createUlidGenerator(
	nowMs: () => number,
	getRandomBytes: RandomBytesSource = webCryptoRandomBytes,
): () => string {
	let highTime = -1;
	let rand80 = 0n;

	return (): string => {
		const now = nowMs();
		if (!Number.isSafeInteger(now) || now < 0 || now > MAX_TIME_48) {
			throw new RangeError("ULID clock outside 48-bit millisecond range");
		}
		if (now > highTime) {
			highTime = now;
			rand80 = bigEndianBytes(getRandomBytes(10)) & MASK_80;
		} else {
			rand80 += 1n;
			if (rand80 > MASK_80) {
				if (highTime >= MAX_TIME_48) {
					throw new RangeError("ULID monotonic sequence exhausted");
				}
				highTime += 1;
				rand80 = 0n;
			}
		}
		return formatUlidFromParts(highTime, rand80);
	};
}

export interface IdentityFactoryService {
	readonly uuidv7: () => Effect.Effect<string>;
	readonly uuidv7Sync: () => string;
	readonly ulid: () => Effect.Effect<string>;
	readonly ulidSync: () => string;
	readonly prefixedId: (prefix: string) => Effect.Effect<string>;
	readonly prefixedIdSync: (prefix: string) => string;
	readonly deriveEffectKey: (
		domain: string,
		...parts: readonly string[]
	) => Effect.Effect<string, MalformedUnicodeError>;
	readonly deriveUuidv7ForCause: (
		timestampMs: number,
		domain: string,
		...parts: readonly string[]
	) => Effect.Effect<string, MalformedUnicodeError>;
	readonly sha256Hex: (input: Uint8Array | string) => Effect.Effect<string>;
	readonly sha256Bytes: (input: Uint8Array | string) => Effect.Effect<Uint8Array<ArrayBuffer>>;
	readonly randomBytes: (length: number) => Uint8Array<ArrayBuffer>;
}

export class IdentityFactory extends Context.Service<IdentityFactory, IdentityFactoryService>()(
	"@hudson/shared/IdentityFactory",
) {}

export interface IdentityFactoryOptions {
	readonly nowMs: () => number;
	readonly randomBytes?: RandomBytesSource;
}

export function makeIdentityFactory(options: IdentityFactoryOptions): IdentityFactoryService {
	const randomSource = options.randomBytes ?? webCryptoRandomBytes;
	const nextUuidv7 = createUuidv7Generator(options.nowMs, randomSource);
	const nextUlid = createUlidGenerator(options.nowMs, randomSource);
	return {
		uuidv7: () => Effect.sync(nextUuidv7),
		uuidv7Sync: nextUuidv7,
		ulid: () => Effect.sync(nextUlid),
		ulidSync: nextUlid,
		prefixedId: (prefix) => Effect.sync(() => `${prefix}${nextUlid()}`),
		prefixedIdSync: (prefix) => `${prefix}${nextUlid()}`,
		deriveEffectKey,
		deriveUuidv7ForCause,
		sha256Hex,
		sha256Bytes,
		randomBytes: randomSource,
	};
}

const defaultIdentityFactory = makeIdentityFactory({
	nowMs: () => Date.now(),
	randomBytes: webCryptoRandomBytes,
});

export function mintUuidv7Sync(): string {
	return defaultIdentityFactory.uuidv7Sync();
}

export function mintUlidSync(): string {
	return defaultIdentityFactory.ulidSync();
}

export const mintUuidv7: Effect.Effect<string> = Effect.gen(function* () {
	const factoryOpt = yield* Effect.serviceOption(IdentityFactory);
	if (Option.isSome(factoryOpt)) return yield* factoryOpt.value.uuidv7();
	const now = yield* Clock.currentTimeMillis;
	const rand74 = bigEndianBytes(webCryptoRandomBytes(10)) & MASK_74;
	return formatUuidv7(BigInt(Math.max(0, Math.floor(now))), rand74);
});

export const mintUlid: Effect.Effect<string> = Effect.gen(function* () {
	const factoryOpt = yield* Effect.serviceOption(IdentityFactory);
	if (Option.isSome(factoryOpt)) return yield* factoryOpt.value.ulid();
	const now = yield* Clock.currentTimeMillis;
	return encodeUlidAt(now);
});

export const mintPrefixedId = (prefix: string): Effect.Effect<string> =>
	Effect.gen(function* () {
		const factoryOpt = yield* Effect.serviceOption(IdentityFactory);
		if (Option.isSome(factoryOpt)) return yield* factoryOpt.value.prefixedId(prefix);
		const now = yield* Clock.currentTimeMillis;
		return `${prefix}${encodeUlidAt(now)}`;
	});

export const IdentityFactoryLive: Layer.Layer<IdentityFactory> = Layer.effect(
	IdentityFactory,
	Effect.gen(function* () {
		const timingOpt = yield* Effect.serviceOption(Timing);
		const clock = yield* Clock.Clock;
		const nowMs = Option.isSome(timingOpt)
			? timingOpt.value.wallMs
			: () => clock.currentTimeMillisUnsafe();
		return makeIdentityFactory({ nowMs, randomBytes: webCryptoRandomBytes });
	}),
);

export function makeTestIdentityFactory(options?: {
	readonly nowMs?: () => number;
	readonly seed?: number;
}): Layer.Layer<IdentityFactory> {
	return Layer.effect(
		IdentityFactory,
		Effect.gen(function* () {
			const timingOpt = yield* Effect.serviceOption(Timing);
			const clock = yield* Clock.Clock;
			const nowMs =
				options?.nowMs ??
				(Option.isSome(timingOpt) ? timingOpt.value.wallMs : () => clock.currentTimeMillisUnsafe());
			const randomSource = deterministicRandomBytes(options?.seed ?? 1);
			return makeIdentityFactory({ nowMs, randomBytes: randomSource });
		}),
	);
}

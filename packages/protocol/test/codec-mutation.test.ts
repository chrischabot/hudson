import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import {
	type BodyEncoding,
	decodeEnvelope,
	decodeEnvelopeBody,
	decodeEnvelopeEffect,
	decodeFlags,
	encodeCompressedEnvelopeEffect,
	encodeEnvelope,
	encodeEnvelopeEffect,
	encodeEnvelopeWithPrefix,
	encodeFlags,
	ProtocolCodecError,
	type ProtocolCodecErrorReason,
	readEnvelopeHeader,
	readUtf8Json,
	readVarint,
	utf8ByteLength,
	varintSize,
	writeUtf8Into,
	writeVarint,
} from "@hudson/protocol/codec";
import { DecodedLimitExceededError } from "@hudson/protocol/compress";
import { validateWireLimits, type WireLimits } from "@hudson/protocol/limits";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as fc from "fast-check";

const RUNS = { numRuns: 300 };
const MAX_U32 = 0xffff_ffff;

function reasonOf(run: () => unknown): ProtocolCodecErrorReason | "none" {
	try {
		run();
		return "none";
	} catch (error) {
		expect(error).toBeInstanceOf(ProtocolCodecError);
		return (error as ProtocolCodecError).reason;
	}
}

function failureOf<A, E>(effect: Effect.Effect<A, E>): E | undefined {
	const exit = Effect.runSyncExit(effect);
	if (Exit.isSuccess(exit)) return undefined;
	const reason = exit.cause.reasons[0];
	return reason?._tag === "Fail" ? reason.error : undefined;
}

async function failureOfAsync<A, E>(effect: Effect.Effect<A, E>): Promise<E | undefined> {
	const exit = await Effect.runPromiseExit(effect);
	if (Exit.isSuccess(exit)) return undefined;
	const reason = exit.cause.reasons[0];
	return reason?._tag === "Fail" ? reason.error : undefined;
}

const boundaryUnits = [
	0x00, 0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xffff,
].map((code) => String.fromCharCode(code));
const utf16Text = fc
	.array(
		fc.oneof(
			fc.constantFrom(...boundaryUnits),
			fc.integer({ min: 0, max: 0xffff }).map((code) => String.fromCharCode(code)),
			fc.string({ unit: "binary", maxLength: 3 }),
		),
		{ maxLength: 24 },
	)
	.map((parts) => parts.join(""));

const headerArb = fc.dictionary(
	fc.string({ unit: "binary", maxLength: 6 }),
	fc.jsonValue({ maxDepth: 2 }),
	{
		maxKeys: 5,
	},
);

function limits(
	maxEncodedBytes: number,
	maxDecodedBytes: number,
	maxHeaderBytes: number,
): WireLimits {
	return { maxEncodedBytes, maxDecodedBytes, maxHeaderBytes };
}

describe("UTF-8 sizing and writing", () => {
	test("utf8ByteLength equals the WHATWG encoder length for arbitrary UTF-16 including lone surrogates", () => {
		fc.assert(
			fc.property(utf16Text, (text) => {
				expect(utf8ByteLength(text)).toBe(Buffer.byteLength(text, "utf8"));
				expect(utf8ByteLength(text)).toBe(new TextEncoder().encode(text).byteLength);
			}),
			RUNS,
		);
		expect(utf8ByteLength("\ud800")).toBe(3);
		expect(utf8ByteLength("\ud800a")).toBe(4);
		expect(utf8ByteLength("􏿿")).toBe(4);
		expect(utf8ByteLength("\ud800𐀀")).toBe(7);
	});

	test("writeUtf8Into writes the encoder bytes at any offset and returns the end offset", () => {
		fc.assert(
			fc.property(utf16Text, fc.nat(8), (text, offset) => {
				const expected = new TextEncoder().encode(text);
				const target = new Uint8Array(offset + expected.byteLength + 3).fill(0xaa);
				const end = writeUtf8Into(text, target, offset, utf8ByteLength(text));
				expect(end).toBe(offset + expected.byteLength);
				expect(Buffer.from(target.subarray(offset, end)).equals(Buffer.from(expected))).toBe(true);
				expect(target.subarray(0, offset).every((byte) => byte === 0xaa)).toBe(true);
				expect(target.subarray(end).every((byte) => byte === 0xaa)).toBe(true);
			}),
			RUNS,
		);
	});
});

describe("varint framing", () => {
	const values = fc.oneof(
		fc.integer({ min: 0, max: MAX_U32 }),
		fc.constantFrom(
			0,
			0x7f,
			0x80,
			0x3fff,
			0x4000,
			0x1f_ffff,
			0x20_0000,
			0xfff_ffff,
			0x1000_0000,
			MAX_U32,
		),
	);

	test("writeVarint, readVarint and varintSize agree for every u32 at any offset", () => {
		fc.assert(
			fc.property(values, fc.nat(6), (value, offset) => {
				const target = new Uint8Array(offset + 6);
				const end = writeVarint(target, offset, value);
				expect(end - offset).toBe(varintSize(value));
				const decoded = readVarint(target, offset);
				expect(decoded).toEqual({ value, nextOffset: end, bytesRead: end - offset });
				let expectedSize = 1;
				for (let rest = Math.floor(value / 128); rest > 0; rest = Math.floor(rest / 128))
					expectedSize++;
				expect(varintSize(value)).toBe(expectedSize);
				for (let i = offset; i < end - 1; i++) expect((target[i] as number) & 0x80).toBe(0x80);
				expect((target[end - 1] as number) & 0x80).toBe(0);
			}),
			RUNS,
		);
	});

	test("varintSize rejects values outside the u32 frame prefix range", () => {
		for (const bad of [
			-1,
			MAX_U32 + 1,
			1.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.MAX_SAFE_INTEGER + 2,
		]) {
			expect(reasonOf(() => varintSize(bad))).toBe("invalid_varint");
		}
		expect(varintSize(MAX_U32)).toBe(5);
		expect(varintSize(0)).toBe(1);
	});

	test("readVarint rejects truncated, overlong, non-canonical and over-u32 encodings", () => {
		expect(reasonOf(() => readVarint(new Uint8Array([]), 0))).toBe("invalid_varint");
		expect(reasonOf(() => readVarint(new Uint8Array([0x80]), 0))).toBe("invalid_varint");
		expect(reasonOf(() => readVarint(new Uint8Array([0x01]), 1))).toBe("invalid_varint");
		expect(reasonOf(() => readVarint(new Uint8Array([0x80, 0x00]), 0))).toBe(
			"non_canonical_varint",
		);
		expect(reasonOf(() => readVarint(new Uint8Array([0xff, 0x80, 0x00]), 0))).toBe(
			"non_canonical_varint",
		);
		expect(reasonOf(() => readVarint(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x10]), 0))).toBe(
			"invalid_varint",
		);
		expect(
			reasonOf(() => readVarint(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x8f, 0x01]), 0)),
		).toBe("invalid_varint");
		expect(readVarint(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x0f]), 0).value).toBe(MAX_U32);
		expect(readVarint(new Uint8Array([0x00]), 0)).toEqual({
			value: 0,
			nextOffset: 1,
			bytesRead: 1,
		});
		expect(readVarint(new Uint8Array([0x7f, 0x81, 0x01]), 1)).toEqual({
			value: 129,
			nextOffset: 3,
			bytesRead: 2,
		});
		fc.assert(
			fc.property(fc.uint8Array({ maxLength: 7 }), (bytes) => {
				let decoded: ReturnType<typeof readVarint> | undefined;
				try {
					decoded = readVarint(bytes, 0);
				} catch (error) {
					expect(error).toBeInstanceOf(ProtocolCodecError);
					return;
				}
				const again = new Uint8Array(6);
				const end = writeVarint(again, 0, decoded.value);
				expect(
					Buffer.from(again.subarray(0, end)).equals(
						Buffer.from(bytes.subarray(0, decoded.bytesRead)),
					),
				).toBe(true);
			}),
			RUNS,
		);
	});

	test("compression flags map exactly to none, deflate-raw and zstd", () => {
		const encodings: BodyEncoding[] = ["none", "deflate-raw", "zstd"];
		expect(encodings.map(encodeFlags)).toEqual([0, 1, 2]);
		for (const encoding of encodings) expect(decodeFlags(encodeFlags(encoding))).toBe(encoding);
		for (let flags = 3; flags < 256; flags++)
			expect(reasonOf(() => decodeFlags(flags))).toBe("invalid_flags");
		expect(reasonOf(() => decodeFlags(-1))).toBe("invalid_flags");
	});
});

describe("envelope encode/decode", () => {
	test("envelopes round-trip headers and bodies with the documented byte layout", () => {
		fc.assert(
			fc.property(
				headerArb,
				fc.uint8Array({ maxLength: 64 }),
				fc.constantFrom<BodyEncoding>("none", "deflate-raw", "zstd"),
				(header, body, encoding) => {
					const bytes = encodeEnvelope(header, body, encoding);
					const json = Buffer.from(JSON.stringify(header), "utf8");
					const prefix = new Uint8Array(6);
					const varintEnd = writeVarint(prefix, 0, json.byteLength);
					expect(
						Buffer.from(bytes).equals(
							Buffer.concat([
								Buffer.from([encodeFlags(encoding)]),
								prefix.subarray(0, varintEnd),
								json,
								body,
							]),
						),
					).toBe(true);
					const decoded = decodeEnvelope(bytes);
					expect(decoded.encoding).toBe(encoding);
					expect(JSON.stringify(decoded.header)).toBe(
						JSON.stringify(JSON.parse(json.toString("utf8"))),
					);
					expect(Buffer.from(decoded.body).equals(Buffer.from(body))).toBe(true);
					const viaEffect = Effect.runSync(
						decodeEnvelopeEffect(Effect.runSync(encodeEnvelopeEffect(header, body, encoding))),
					);
					expect(Buffer.from(viaEffect.body).equals(Buffer.from(body))).toBe(true);
				},
			),
			RUNS,
		);
		expect(encodeEnvelope({}).byteLength).toBe(4);
		expect(decodeEnvelope(encodeEnvelope({ a: 1 })).body.byteLength).toBe(0);
	});

	test("prefix reservation leaves exactly prefixBytes zero bytes ahead of the same envelope", () => {
		fc.assert(
			fc.property(
				headerArb,
				fc.uint8Array({ maxLength: 16 }),
				fc.integer({ min: 0, max: 64 }),
				(header, body, prefixBytes) => {
					const plain = encodeEnvelope(header, body);
					const prefixed = encodeEnvelopeWithPrefix(header, body, "none", undefined, prefixBytes);
					expect(prefixed.byteLength).toBe(prefixBytes + plain.byteLength);
					expect(prefixed.subarray(0, prefixBytes).every((byte) => byte === 0)).toBe(true);
					expect(Buffer.from(prefixed.subarray(prefixBytes)).equals(Buffer.from(plain))).toBe(true);
				},
			),
			{ numRuns: 100 },
		);
		for (const bad of [-1, 65, 1.5, Number.NaN]) {
			expect(reasonOf(() => encodeEnvelopeWithPrefix({}, undefined, "none", undefined, bad))).toBe(
				"invalid_prefix",
			);
		}
		expect(encodeEnvelopeWithPrefix({}, undefined).byteLength).toBe(4);
	});

	test("encoded, header and decoded limits are inclusive bounds on both encode and decode", () => {
		fc.assert(
			fc.property(headerArb, fc.uint8Array({ maxLength: 40 }), (header, body) => {
				const exact = encodeEnvelope(header, body);
				const headerLen = Buffer.byteLength(JSON.stringify(header), "utf8");
				const size = exact.byteLength;
				const roomy = 1 << 20;
				expect(
					encodeEnvelope(header, body, "none", limits(size, roomy, headerLen)).byteLength,
				).toBe(size);
				expect(decodeEnvelope(exact, limits(size, roomy, headerLen)).body.byteLength).toBe(
					body.byteLength,
				);
				expect(
					reasonOf(() =>
						encodeEnvelope(
							header,
							body,
							"none",
							limits(size - 1, roomy, Math.min(headerLen, size - 1)),
						),
					),
				).toBe(size - 1 < headerLen ? "header_limit_exceeded" : "encoded_limit_exceeded");
				expect(
					reasonOf(() =>
						decodeEnvelope(exact, limits(size - 1, roomy, Math.min(headerLen, size - 1))),
					),
				).toBe("encoded_limit_exceeded");
				if (headerLen > 1) {
					expect(
						reasonOf(() =>
							encodeEnvelope(header, body, "none", limits(roomy, roomy, headerLen - 1)),
						),
					).toBe("header_limit_exceeded");
					expect(reasonOf(() => decodeEnvelope(exact, limits(roomy, roomy, headerLen - 1)))).toBe(
						"header_limit_exceeded",
					);
				}
				if (body.byteLength > 0) {
					expect(
						encodeEnvelope(header, body, "none", limits(roomy, body.byteLength, roomy)).byteLength,
					).toBe(size);
					expect(decodeEnvelope(exact, limits(roomy, body.byteLength, roomy)).body.byteLength).toBe(
						body.byteLength,
					);
					expect(
						reasonOf(() =>
							encodeEnvelope(header, body, "none", limits(roomy, body.byteLength - 1 || 1, roomy)),
						),
					).toBe(body.byteLength - 1 === 0 ? "none" : "decoded_limit_exceeded");
					if (body.byteLength > 1) {
						expect(
							reasonOf(() => decodeEnvelope(exact, limits(roomy, body.byteLength - 1, roomy))),
						).toBe("decoded_limit_exceeded");
						const compressed = encodeEnvelope(
							header,
							body,
							"zstd",
							limits(roomy, body.byteLength - 1, roomy),
						);
						expect(
							decodeEnvelope(compressed, limits(roomy, body.byteLength - 1, roomy)).encoding,
						).toBe("zstd");
					}
				}
				expect(encodeEnvelopeWithPrefix(header, body, "none", undefined, 0, size).byteLength).toBe(
					size,
				);
				expect(
					reasonOf(() => encodeEnvelopeWithPrefix(header, body, "none", undefined, 0, size - 1)),
				).toBe("encoded_limit_exceeded");
			}),
			{ numRuns: 150 },
		);
	});

	test("malformed envelopes fail with precise typed reasons", () => {
		const good = encodeEnvelope({ a: 1 }, new Uint8Array([1, 2]));
		expect(reasonOf(() => decodeEnvelope(new Uint8Array(0)))).toBe("invalid_flags");
		expect(reasonOf(() => decodeEnvelope(Uint8Array.from([3, ...good.subarray(1)])))).toBe(
			"invalid_flags",
		);
		expect(reasonOf(() => decodeEnvelope(good.subarray(0, 5)))).toBe("truncated_header");
		expect(reasonOf(() => decodeEnvelope(new Uint8Array([0])))).toBe("invalid_varint");
		expect(reasonOf(() => decodeEnvelope(new Uint8Array([0, 0x80, 0x00])))).toBe(
			"non_canonical_varint",
		);
		const header = (text: string) => {
			const json = Buffer.from(text, "utf8");
			return new Uint8Array([0, json.byteLength, ...json]);
		};
		expect(decodeEnvelope(header("{}")).header).toEqual({});
		expect(reasonOf(() => decodeEnvelope(header("[]")))).toBe("invalid_header_object");
		expect(reasonOf(() => decodeEnvelope(header("null")))).toBe("invalid_header_object");
		expect(reasonOf(() => decodeEnvelope(header("7")))).toBe("invalid_header_object");
		expect(reasonOf(() => decodeEnvelope(header('"s"')))).toBe("invalid_header_object");
		expect(reasonOf(() => decodeEnvelope(header("{")))).toBe("invalid_json");
		expect(reasonOf(() => decodeEnvelope(new Uint8Array([0, 2, 0x22, 0xff])))).toBe("invalid_json");
		expect(reasonOf(() => readUtf8Json(new Uint8Array([0xc3])))).toBe("invalid_json");
		expect(readUtf8Json(Buffer.from('{"k":[1]}'))).toEqual({ k: [1] });
		expect(reasonOf(() => readEnvelopeHeader(Buffer.from("[1]")))).toBe("invalid_header_object");
		for (const bad of [null, [], "x", 1] as unknown[]) {
			expect(reasonOf(() => encodeEnvelope(bad as Record<string, unknown>))).toBe(
				"invalid_header_object",
			);
		}
		expect(reasonOf(() => encodeEnvelope({}, undefined, "none", limits(0, 1, 1)))).toBe(
			"invalid_limits",
		);
		expect(reasonOf(() => encodeEnvelope({}, undefined, "none", limits(8, 0, 1)))).toBe(
			"invalid_limits",
		);
		expect(reasonOf(() => decodeEnvelope(good, limits(8, 8, 9)))).toBe("invalid_limits");
		expect(reasonOf(() => encodeEnvelopeWithPrefix({}, undefined, "none", undefined, 0, 0))).toBe(
			"invalid_limits",
		);
		const bigint = failureOf(encodeEnvelopeEffect({ n: 1n }));
		expect(bigint).toBeInstanceOf(ProtocolCodecError);
		expect(bigint?.reason).toBe("invalid_json");
		expect(failureOf(decodeEnvelopeEffect(new Uint8Array(0)))?.reason).toBe("invalid_flags");
	});
});

describe("envelope bodies", () => {
	test("uncompressed bodies are returned only within a valid decoded limit", async () => {
		const envelope = decodeEnvelope(encodeEnvelope({}, new Uint8Array([1, 2, 3])));
		expect([...Effect.runSync(decodeEnvelopeBody(envelope, { maxDecodedBytes: 3 }))]).toEqual([
			1, 2, 3,
		]);
		expect([...Effect.runSync(decodeEnvelopeBody(envelope))]).toEqual([1, 2, 3]);
		for (const maxDecodedBytes of [2, -1, 1.5, MAX_U32 + 1]) {
			const error = await failureOfAsync(decodeEnvelopeBody(envelope, { maxDecodedBytes }));
			expect(error).toBeInstanceOf(DecodedLimitExceededError);
		}
		const empty = decodeEnvelope(encodeEnvelope({}));
		expect(Effect.runSync(decodeEnvelopeBody(empty, { maxDecodedBytes: 0 })).byteLength).toBe(0);
		expect(Effect.runSync(decodeEnvelopeBody(empty, { maxDecodedBytes: MAX_U32 })).byteLength).toBe(
			0,
		);
	});

	test("compressed envelopes round-trip and respect raw and encoded ceilings", async () => {
		await fc.assert(
			fc.asyncProperty(
				headerArb,
				fc.uint8Array({ maxLength: 200 }),
				fc.constantFrom<BodyEncoding>("none", "deflate-raw", "zstd"),
				async (header, raw, encoding) => {
					const bytes = await Effect.runPromise(
						encodeCompressedEnvelopeEffect(header, raw, encoding),
					);
					const envelope = decodeEnvelope(bytes);
					expect(envelope.encoding).toBe(encoding);
					const body = await Effect.runPromise(
						decodeEnvelopeBody(envelope, { maxDecodedBytes: raw.byteLength }),
					);
					expect(Buffer.from(body).equals(Buffer.from(raw))).toBe(true);
					if (raw.byteLength > 0) {
						const tooBig = await failureOfAsync(
							encodeCompressedEnvelopeEffect(
								header,
								raw,
								encoding,
								limits(1 << 20, raw.byteLength - 1 || 1, 1 << 16),
							),
						);
						if (raw.byteLength > 1) {
							expect(tooBig).toBeInstanceOf(ProtocolCodecError);
							expect((tooBig as ProtocolCodecError).reason).toBe("decoded_limit_exceeded");
						}
					}
				},
			),
			{ numRuns: 60 },
		);
		const invalid = await failureOfAsync(
			encodeCompressedEnvelopeEffect({}, new Uint8Array(1), "zstd", limits(0, 1, 1)),
		);
		expect((invalid as ProtocolCodecError).reason).toBe("invalid_limits");
		const exact = await Effect.runPromise(
			encodeCompressedEnvelopeEffect({}, new Uint8Array(4), "none", limits(1 << 10, 4, 1 << 8)),
		);
		expect(decodeEnvelope(exact).body.byteLength).toBe(4);
	});
});

describe("codec diagnostics and strict decoding", () => {
	const frame = (headerBytes: readonly number[]) => {
		const out = new Uint8Array(2 + headerBytes.length);
		out[0] = 0;
		out[1] = headerBytes.length;
		out.set(headerBytes, 2);
		return out;
	};

	test("header JSON must be strict UTF-8 without a byte-order mark", () => {
		const ascii = (text: string) => [...Buffer.from(text, "utf8")];
		expect(readEnvelopeHeader(frame(ascii('{"a":"b"}')).subarray(2))).toEqual({ a: "b" });
		expect(decodeEnvelope(frame(ascii('{"a":"é"}'))).header).toEqual({ a: "é" });
		const invalid = [...ascii('{"a":"'), 0xff, ...ascii('"}')];
		expect(reasonOf(() => decodeEnvelope(frame(invalid)))).toBe("invalid_json");
		expect(reasonOf(() => readUtf8Json(Uint8Array.from(invalid)))).toBe("invalid_json");
		const overlong = [...ascii('{"a":"'), 0xc0, 0xaf, ...ascii('"}')];
		expect(reasonOf(() => decodeEnvelope(frame(overlong)))).toBe("invalid_json");
		const bom = [0xef, 0xbb, 0xbf, ...ascii("{}")];
		expect(reasonOf(() => decodeEnvelope(frame(bom)))).toBe("invalid_json");
		expect(reasonOf(() => readUtf8Json(Uint8Array.from(bom)))).toBe("invalid_json");
	});

	test("an envelope ceiling of one byte is a valid limit that no envelope fits", () => {
		expect(reasonOf(() => encodeEnvelopeWithPrefix({}, undefined, "none", undefined, 0, 1))).toBe(
			"encoded_limit_exceeded",
		);
		expect(reasonOf(() => encodeEnvelopeWithPrefix({}, undefined, "none", undefined, 0, 2))).toBe(
			"encoded_limit_exceeded",
		);
	});

	test("wrapped errors keep the underlying message rather than its string form", () => {
		let native = "";
		try {
			JSON.stringify({ n: 1n });
		} catch (error) {
			native = (error as Error).message;
		}
		const bigint = failureOf(encodeEnvelopeEffect({ n: 1n }));
		expect(bigint?.message).toBe(native);
		const bad: WireLimits = { maxEncodedBytes: 0, maxDecodedBytes: 1, maxHeaderBytes: 1 };
		let expected = "";
		try {
			validateWireLimits(bad);
		} catch (error) {
			expected = (error as Error).message;
		}
		expect(expected.length).toBeGreaterThan(0);
		expect(expected).not.toBe("invalid wire limits");
		expect(failureOf(encodeEnvelopeEffect({}, undefined, "none", bad))?.message).toBe(expected);
		expect(reasonOf(() => decodeEnvelope(encodeEnvelope({}), bad))).toBe("invalid_limits");
	});

	test("invalid decoded-body limits are rejected as invalid, not as exceeded", async () => {
		const envelope = decodeEnvelope(encodeEnvelope({}, new Uint8Array([1, 2, 3])));
		for (const maxDecodedBytes of [Number.NaN, -1, 1.5, Number.POSITIVE_INFINITY, MAX_U32 + 1]) {
			const error = await failureOfAsync(decodeEnvelopeBody(envelope, { maxDecodedBytes }));
			expect(error).toBeInstanceOf(DecodedLimitExceededError);
			expect([maxDecodedBytes, error?.message]).toEqual([
				maxDecodedBytes,
				`invalid decoded body limit: ${String(maxDecodedBytes)}`,
			]);
		}
		const exceeded = await failureOfAsync(decodeEnvelopeBody(envelope, { maxDecodedBytes: 2 }));
		expect(exceeded?.message).toBe("decoded body exceeded limit of 2 bytes");
	});

	test("an aborted signal stops compressed body decoding", async () => {
		const raw = new Uint8Array(4096).fill(7);
		for (const encoding of ["deflate-raw", "zstd"] as const) {
			const envelope = decodeEnvelope(
				await Effect.runPromise(encodeCompressedEnvelopeEffect({}, raw, encoding)),
			);
			const ok = await Effect.runPromise(
				decodeEnvelopeBody(envelope, { maxDecodedBytes: 4096, inputChunkBytes: 7 }),
			);
			expect(Buffer.from(ok).equals(Buffer.from(raw))).toBe(true);
			const aborted = await Effect.runPromiseExit(
				decodeEnvelopeBody(envelope, { maxDecodedBytes: 4096, signal: AbortSignal.abort() }),
			);
			expect([encoding, Exit.isSuccess(aborted)]).toEqual([encoding, false]);
		}
	});
});

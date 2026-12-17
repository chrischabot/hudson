import { describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
	CanonicalJsonError,
	type CanonicalJsonErrorCode,
	canonicalBytes,
	canonicalJson,
	canonicalJsonEffect,
	canonicalStringify,
	copyJson,
	createSha256,
	equalCanonicalJson,
	isJsonValue,
	type JsonValue,
	sha256Bytes,
	sha256Hex,
	signedBytes,
} from "@hudson/protocol/canonical";
import {
	base32Encode,
	base64UrlDecode,
	base64UrlEncode,
	CryptoError,
	concatBytes,
	constantTimeEqual,
	hexDecode,
	hexEncode,
	toOwnedBytes,
	zeroize,
} from "@hudson/protocol/encoding";
import {
	ConversationId,
	isNonNegativeSafeInt,
	isPositiveSafeInt,
	isSafeInt,
	isUlid,
	isUuidV7,
	NonNegativeInt,
	PositiveInt,
	ROOT_CONVERSATION_ID,
	StreamId,
	ThreadId,
} from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as fc from "fast-check";

const RUNS = { numRuns: 300 };

function modelCanonical(value: JsonValue): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map(modelCanonical).join(",")}]`;
	const record = value as { readonly [key: string]: JsonValue };
	return `{${Object.keys(record)
		.sort()
		.map((key) => `${JSON.stringify(key)}:${modelCanonical(record[key] as JsonValue)}`)
		.join(",")}}`;
}

function reversedKeys(value: JsonValue): JsonValue {
	if (value === null || typeof value !== "object") return value;
	if (Array.isArray(value)) return value.map(reversedKeys);
	const record = value as { readonly [key: string]: JsonValue };
	const out: Record<string, JsonValue> = {};
	for (const key of Object.keys(record).reverse()) {
		Object.defineProperty(out, key, {
			value: reversedKeys(record[key] as JsonValue),
			enumerable: true,
			writable: true,
			configurable: true,
		});
	}
	return out;
}

const unicodeKey = fc.string({ unit: "binary", maxLength: 6 });
const jsonValue = fc.jsonValue({ maxDepth: 4 }) as fc.Arbitrary<JsonValue>;
const unicodeJson: fc.Arbitrary<JsonValue> = fc.letrec<{ node: JsonValue }>((tie) => ({
	node: fc.oneof(
		{ depthSize: "small", withCrossShrink: true },
		fc.constant(null),
		fc.boolean(),
		fc.double({ noNaN: true, noDefaultInfinity: true }),
		fc.string({ unit: "binary", maxLength: 8 }),
		fc.array(tie("node"), { maxLength: 4 }),
		fc.dictionary(unicodeKey, tie("node"), { maxKeys: 4 }),
	),
})).node;

function nest(inner: unknown, path: readonly (string | number)[]): unknown {
	let value = inner;
	for (const step of [...path].reverse()) {
		value =
			typeof step === "number"
				? [...Array.from({ length: step }, () => 1), value]
				: { [step]: value, "~pad": 1 };
	}
	return value;
}

const nestingPath = fc.array(fc.oneof(fc.nat(3), fc.string({ maxLength: 3 })), { maxLength: 4 });

function invalidCases(): ReadonlyArray<readonly [CanonicalJsonErrorCode, () => unknown]> {
	return [
		["non_finite_number", () => Number.NaN],
		["non_finite_number", () => Number.POSITIVE_INFINITY],
		["non_finite_number", () => Number.NEGATIVE_INFINITY],
		["lone_surrogate", () => "a\ud800"],
		["lone_surrogate", () => "\udc00b"],
		["lone_surrogate", () => ({ "\ud83d": 1 })],
		["unsupported_value", () => undefined],
		["unsupported_value", () => 1n],
		["unsupported_value", () => Symbol("x")],
		["unsupported_value", () => () => 1],
		["non_plain_object", () => new Date(0)],
		["non_plain_object", () => new Map()],
		["non_plain_object", () => new (class Plain {})()],
		["non_plain_object", () => Object.setPrototypeOf([1], Object.prototype)],
		["non_plain_object", () => new Uint8Array(2)],
		[
			"accessor_or_hole",
			() => {
				const holed: unknown[] = [1];
				holed.length = 3;
				return holed;
			},
		],
		[
			"accessor_or_hole",
			() =>
				Object.defineProperty({}, "x", {
					get: () => 1,
					enumerable: true,
				}),
		],
		[
			"accessor_or_hole",
			() =>
				Object.defineProperty([1, 2], "1", {
					get: () => 2,
					enumerable: true,
				}),
		],
		["custom_to_json", () => ({ toJSON: () => 1 })],
		[
			"custom_to_json",
			() =>
				Object.defineProperty({}, "toJSON", {
					get: () => "x",
					enumerable: true,
				}),
		],
		[
			"circular_reference",
			() => {
				const loop: Record<string, unknown> = { a: 1 };
				loop.self = loop;
				return loop;
			},
		],
		[
			"circular_reference",
			() => {
				const loop: unknown[] = [1];
				loop.push([loop]);
				return loop;
			},
		],
	];
}

function codeOf(run: () => unknown): CanonicalJsonErrorCode | "none" {
	try {
		run();
		return "none";
	} catch (error) {
		expect(error).toBeInstanceOf(CanonicalJsonError);
		return (error as CanonicalJsonError).code;
	}
}

describe("canonical JSON protected invariants", () => {
	test("canonical form matches the sorted-key model, ignores insertion order, and round-trips", () => {
		fc.assert(
			fc.property(fc.oneof(jsonValue, unicodeJson), (value) => {
				const canonical = canonicalJson(value);
				expect(canonical).toBe(modelCanonical(value));
				expect(canonicalJson(reversedKeys(value))).toBe(canonical);
				expect(canonicalJson(JSON.parse(canonical))).toBe(canonical);
				expect(isJsonValue(value)).toBe(true);
				expect(equalCanonicalJson(value, reversedKeys(value))).toBe(true);
				expect(new TextDecoder().decode(canonicalBytes(value))).toBe(canonical);
				expect(Effect.runSync(canonicalJsonEffect(value))).toBe(canonical);
				const copy = copyJson(value);
				expect(canonicalJson(copy)).toBe(canonical);
				if (value !== null && typeof value === "object") expect(copy).not.toBe(value);
			}),
			RUNS,
		);
	});

	test("distinct canonical values are never reported equal", () => {
		fc.assert(
			fc.property(jsonValue, jsonValue, (left, right) => {
				expect(equalCanonicalJson(left, right)).toBe(
					modelCanonical(left) === modelCanonical(right),
				);
			}),
			RUNS,
		);
	});

	test("keys sort by UTF-16 code units, not code points or locale", () => {
		const value = { "￿": 1, "😀": 2, b: 3, B: 4, "": 5, a: 6, é: 7 };
		expect(canonicalJson(value)).toBe('{"":5,"B":4,"a":6,"b":3,"é":7,"😀":2,"￿":1}');
	});

	test("negative zero canonicalises to zero everywhere", () => {
		expect(canonicalJson(-0)).toBe("0");
		expect(canonicalJson({ z: [-0] })).toBe('{"z":[0]}');
		expect(Object.is(copyJson(-0), 0)).toBe(true);
		expect(Object.is((copyJson({ z: -0 }) as { z: number }).z, 0)).toBe(true);
		expect(Object.is(copyJson(0), 0)).toBe(true);
		expect(Object.is(copyJson(-1.5), -1.5)).toBe(true);
	});

	test("every invalid input is rejected with the same typed code by every entrypoint at any depth", () => {
		for (const [code, make] of invalidCases()) {
			fc.assert(
				fc.property(nestingPath, (path) => {
					const value = nest(make(), path);
					expect(codeOf(() => canonicalJson(value))).toBe(code);
					expect(codeOf(() => copyJson(value as JsonValue))).toBe(code);
					expect(isJsonValue(value)).toBe(false);
					const exit = Effect.runSyncExit(canonicalJsonEffect(value));
					expect(Exit.isFailure(exit)).toBe(true);
					if (Exit.isFailure(exit)) {
						const failure = exit.cause.reasons[0];
						expect(failure?._tag).toBe("Fail");
						if (failure?._tag === "Fail") {
							expect((failure.error as CanonicalJsonError).code).toBe(code);
						}
					}
				}),
				{ numRuns: 25 },
			);
		}
	});

	test("null-prototype objects, shared references, and data-valued toJSON keys are valid JSON", () => {
		const bare = Object.assign(Object.create(null) as Record<string, unknown>, { b: 1, a: [true] });
		const shared = { x: [1] };
		const values: unknown[] = [
			bare,
			{ p: shared, q: shared, r: [shared, shared] },
			{ toJSON: 1, z: null },
			{ toJSON: "text" },
			[[], {}, [{}]],
		];
		for (const value of values) {
			expect(isJsonValue(value)).toBe(true);
			const canonical = canonicalJson(value);
			expect(canonical).toBe(modelCanonical(JSON.parse(JSON.stringify(value)) as JsonValue));
			expect(canonicalJson(copyJson(value as JsonValue))).toBe(canonical);
		}
		expect(canonicalJson(bare)).toBe('{"a":[true],"b":1}');
	});

	test("copyJson keeps __proto__ as an own data key and is fully detached from its input", () => {
		const parsed = JSON.parse('{"__proto__":{"polluted":true},"a":[{"b":1}]}') as JsonValue;
		const copy = copyJson(parsed) as Record<string, unknown>;
		expect(Object.hasOwn(copy, "__proto__")).toBe(true);
		expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
		expect(canonicalJson(copy)).toBe('{"__proto__":{"polluted":true},"a":[{"b":1}]}');
		((copy.a as Record<string, unknown>[])[0] as Record<string, unknown>).b = 2;
		expect(canonicalJson(parsed)).toBe('{"__proto__":{"polluted":true},"a":[{"b":1}]}');
	});

	test("signedBytes binds a well-formed NUL-free domain tag ahead of the canonical record", () => {
		fc.assert(
			fc.property(
				fc
					.string({ unit: "binary", minLength: 1, maxLength: 12 })
					.filter((tag) => !tag.includes("\0")),
				jsonValue,
				(tag, record) => {
					const bytes = signedBytes(tag, record);
					expect(
						Buffer.from(bytes).equals(Buffer.from(`${tag}\0${modelCanonical(record)}`, "utf8")),
					).toBe(true);
				},
			),
			RUNS,
		);
		for (const tag of ["", "a\0b", "\0", "x\ud800"]) {
			expect(codeOf(() => signedBytes(tag, {}))).toBe("invalid_domain");
		}
	});

	test("sha256 helpers agree with node:crypto for one-shot, string, and chunked input", () => {
		fc.assert(
			fc.property(
				fc.uint8Array({ maxLength: 300 }),
				fc.array(fc.nat(300), { maxLength: 5 }),
				(bytes, cuts) => {
					const expected = createHash("sha256").update(bytes).digest();
					expect(sha256Hex(bytes)).toBe(expected.toString("hex"));
					expect(Buffer.from(sha256Bytes(bytes)).equals(expected)).toBe(true);
					const hasher = createSha256();
					let offset = 0;
					for (const cut of [...cuts].sort((a, b) => a - b)) {
						const end = Math.min(cut, bytes.length);
						if (end < offset) continue;
						hasher.update(bytes.subarray(offset, end));
						offset = end;
					}
					hasher.update(bytes.subarray(offset));
					expect(Buffer.from(hasher.digest()).equals(expected)).toBe(true);
				},
			),
			RUNS,
		);
		fc.assert(
			fc.property(fc.string({ unit: "binary", maxLength: 40 }), (text) => {
				expect(sha256Hex(text)).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
			}),
			RUNS,
		);
	});

	test("canonicalStringify drops undefined members and sorts keys at every level", () => {
		const withUndefined = fc.letrec<{ node: unknown }>((tie) => ({
			node: fc.oneof(
				{ depthSize: "small" },
				fc.constant(null),
				fc.boolean(),
				fc.integer(),
				fc.string({ maxLength: 4 }),
				fc.array(tie("node"), { maxLength: 3 }),
				fc.dictionary(fc.string({ maxLength: 3 }), fc.oneof(tie("node"), fc.constant(undefined)), {
					maxKeys: 4,
				}),
			),
		})).node;
		const model = (value: unknown): string => {
			if (value === null || typeof value !== "object") return JSON.stringify(value) as string;
			if (Array.isArray(value)) return `[${value.map(model).join(",")}]`;
			const record = value as Record<string, unknown>;
			return `{${Object.keys(record)
				.filter((key) => record[key] !== undefined)
				.sort()
				.map((key) => `${JSON.stringify(key)}:${model(record[key])}`)
				.join(",")}}`;
		};
		fc.assert(
			fc.property(withUndefined, (value) => {
				expect(canonicalStringify(value)).toBe(model(value));
			}),
			RUNS,
		);
	});
});

function base32Model(bytes: Uint8Array): string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
	const bits = [...bytes].map((byte) => byte.toString(2).padStart(8, "0")).join("");
	let out = "";
	for (let i = 0; i < bits.length; i += 5) {
		out += alphabet[Number.parseInt(bits.slice(i, i + 5).padEnd(5, "0"), 2)];
	}
	return out;
}

function cryptoCode(run: () => unknown): string {
	try {
		run();
		return "none";
	} catch (error) {
		expect(error).toBeInstanceOf(CryptoError);
		return (error as CryptoError).code;
	}
}

describe("byte encodings protected invariants", () => {
	test("base64url, hex and base32 match independent encoders and round-trip canonically", () => {
		fc.assert(
			fc.property(fc.uint8Array({ maxLength: 96 }), (bytes) => {
				const b64 = base64UrlEncode(bytes);
				expect(b64).toBe(Buffer.from(bytes).toString("base64url"));
				expect(Buffer.from(base64UrlDecode(b64)).equals(Buffer.from(bytes))).toBe(true);
				const hex = hexEncode(bytes);
				expect(hex).toBe(Buffer.from(bytes).toString("hex"));
				expect(Buffer.from(hexDecode(hex)).equals(Buffer.from(bytes))).toBe(true);
				expect(Buffer.from(hexDecode(hex.toUpperCase())).equals(Buffer.from(bytes))).toBe(true);
				expect(base32Encode(bytes)).toBe(base32Model(bytes));
			}),
			RUNS,
		);
	});

	test("base64url encodes inputs larger than one conversion chunk exactly", () => {
		for (const size of [0x7fff, 0x8000, 0x8001, 0x10001]) {
			const bytes = new Uint8Array(size).map((_v, i) => (i * 31 + 7) & 0xff);
			expect(base64UrlEncode(bytes)).toBe(Buffer.from(bytes).toString("base64url"));
		}
	});

	test("base64url rejects foreign alphabets, impossible lengths and non-canonical trailing bits", () => {
		fc.assert(
			fc.property(fc.uint8Array({ minLength: 1, maxLength: 40 }), (bytes) => {
				const b64 = base64UrlEncode(bytes);
				if (b64.length % 4 !== 0) {
					const last = b64.at(-1) as string;
					const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
					const index = alphabet.indexOf(last);
					const sibling = alphabet[index ^ 1] as string;
					expect(cryptoCode(() => base64UrlDecode(b64.slice(0, -1) + sibling))).toBe(
						"invalid_encoding",
					);
				}
				expect(cryptoCode(() => base64UrlDecode(`${b64}=`))).toBe("invalid_encoding");
				expect(cryptoCode(() => base64UrlDecode(`${b64.slice(0, 1)}+${b64.slice(1)}`))).toBe(
					"invalid_encoding",
				);
			}),
			RUNS,
		);
		expect(cryptoCode(() => base64UrlDecode("A"))).toBe("invalid_encoding");
		expect(cryptoCode(() => base64UrlDecode("AAAAA"))).toBe("invalid_encoding");
		expect(base64UrlDecode("").byteLength).toBe(0);
		expect([...base64UrlDecode("AA")]).toEqual([0]);
		expect([...base64UrlDecode("AAA")]).toEqual([0, 0]);
		expect([...base64UrlDecode("_-8")]).toEqual([255, 239]);
	});

	test("hexDecode rejects odd lengths and non-hex digits", () => {
		fc.assert(
			fc.property(
				fc.uint8Array({ maxLength: 20 }),
				fc.constantFrom("g", "z", " ", "-", "0x"),
				(bytes, junk) => {
					const hex = hexEncode(bytes);
					expect(cryptoCode(() => hexDecode(`${hex}0`))).toBe("invalid_encoding");
					expect(cryptoCode(() => hexDecode(`${junk}${junk.length === 1 ? "0" : ""}${hex}`))).toBe(
						"invalid_encoding",
					);
				},
			),
			RUNS,
		);
		expect(hexDecode("").byteLength).toBe(0);
	});

	test("constantTimeEqual is exact byte equality", () => {
		fc.assert(
			fc.property(
				fc.uint8Array({ maxLength: 24 }),
				fc.uint8Array({ maxLength: 24 }),
				fc.nat(),
				(left, right, flip) => {
					expect(constantTimeEqual(left, right)).toBe(Buffer.from(left).equals(Buffer.from(right)));
					expect(constantTimeEqual(left, Uint8Array.from(left))).toBe(true);
					if (left.length > 0) {
						const changed = Uint8Array.from(left);
						const at = flip % changed.length;
						changed[at] = (changed[at] as number) ^ (1 << (flip % 8));
						expect(constantTimeEqual(left, changed)).toBe(false);
						expect(constantTimeEqual(left, left.subarray(1))).toBe(false);
					}
				},
			),
			RUNS,
		);
	});

	test("concatBytes, toOwnedBytes and zeroize produce detached exact byte copies", () => {
		fc.assert(
			fc.property(fc.array(fc.uint8Array({ maxLength: 12 }), { maxLength: 5 }), (parts) => {
				const joined = concatBytes(...parts);
				expect(Buffer.from(joined).equals(Buffer.concat(parts))).toBe(true);
				const source = Uint8Array.from([9, ...joined, 9]);
				const view = source.subarray(1, source.length - 1);
				const owned = toOwnedBytes(view);
				expect(owned.byteOffset).toBe(0);
				expect(owned.byteLength).toBe(view.byteLength);
				expect(Buffer.from(owned).equals(Buffer.from(joined))).toBe(true);
				zeroize(view);
				expect(view.every((byte) => byte === 0)).toBe(true);
				expect(Buffer.from(owned).equals(Buffer.from(joined))).toBe(true);
				expect(source[0]).toBe(9);
				expect(source.at(-1)).toBe(9);
			}),
			RUNS,
		);
	});
});

const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ulidArb = fc
	.tuple(
		fc.constantFrom(..."01234567"),
		fc.array(fc.constantFrom(...crockford), { minLength: 25, maxLength: 25 }),
	)
	.map(([head, tail]) => head + tail.join(""));
const hexDigit = fc.constantFrom(..."0123456789abcdefABCDEF");
const hexRun = (n: number) =>
	fc.array(hexDigit, { minLength: n, maxLength: n }).map((d) => d.join(""));
const uuidV7Arb = fc
	.tuple(hexRun(8), hexRun(4), hexRun(3), fc.constantFrom(..."89abAB"), hexRun(3), hexRun(12))
	.map(([a, b, c, v, d, e]) => `${a}-${b}-7${c}-${v}${d}-${e}`);

describe("identifier predicates and schemas", () => {
	test("safe-integer predicates match their numeric definitions at every boundary", () => {
		const numbers = fc.oneof(
			fc.integer({ min: -3, max: 3 }),
			fc.double(),
			fc.constantFrom(
				Number.MAX_SAFE_INTEGER,
				Number.MAX_SAFE_INTEGER + 1,
				Number.MIN_SAFE_INTEGER,
				Number.MIN_SAFE_INTEGER - 1,
				0.5,
				-0,
				Number.NaN,
			),
		);
		fc.assert(
			fc.property(fc.oneof(numbers, fc.anything()), (value) => {
				const safe = typeof value === "number" && Number.isSafeInteger(value);
				expect(isSafeInt(value)).toBe(safe);
				expect(isNonNegativeSafeInt(value)).toBe(safe && (value as number) >= 0);
				expect(isPositiveSafeInt(value)).toBe(safe && (value as number) >= 1);
				expect(Schema.is(NonNegativeInt)(value)).toBe(safe && (value as number) >= 0);
				expect(Schema.is(PositiveInt)(value)).toBe(safe && (value as number) >= 1);
			}),
			RUNS,
		);
		expect(isNonNegativeSafeInt(0)).toBe(true);
		expect(isNonNegativeSafeInt(-1)).toBe(false);
		expect(isPositiveSafeInt(1)).toBe(true);
		expect(isPositiveSafeInt(0)).toBe(false);
		expect(isSafeInt("1")).toBe(false);
	});

	test("ULID and UUIDv7 predicates accept only well-formed strings", () => {
		fc.assert(
			fc.property(ulidArb, uuidV7Arb, fc.string({ maxLength: 40 }), (ulid, uuid, junk) => {
				expect(isUlid(ulid)).toBe(true);
				expect(isUuidV7(uuid)).toBe(true);
				expect(isUlid(uuid)).toBe(false);
				expect(isUuidV7(ulid)).toBe(false);
				expect(isUlid(`8${ulid.slice(1)}`)).toBe(false);
				expect(isUlid(`${ulid}0`)).toBe(false);
				expect(isUuidV7(`${uuid.slice(0, 14)}4${uuid.slice(15)}`)).toBe(false);
				expect(isUlid({ toString: () => ulid })).toBe(false);
				expect(isUuidV7({ toString: () => uuid })).toBe(false);
				expect(isUlid([ulid])).toBe(false);
				expect(isUuidV7([uuid])).toBe(false);
				expect(isUlid(junk)).toBe(/^[0-7][0-9A-HJKMNP-TV-Z]{25}$/u.test(junk));
				expect(Schema.is(ThreadId)(`thr_${ulid}`)).toBe(true);
				expect(Schema.is(ThreadId)(ulid)).toBe(false);
			}),
			RUNS,
		);
	});

	test("stream ids are 1 to 256 characters and the root conversation is 1", () => {
		const is = Schema.is(StreamId);
		expect(is("")).toBe(false);
		expect(is("s")).toBe(true);
		expect(is("s".repeat(256))).toBe(true);
		expect(is("s".repeat(257))).toBe(false);
		expect(is("s".repeat(255))).toBe(true);
		expect(is("ss")).toBe(true);
		expect(ROOT_CONVERSATION_ID).toBe(Schema.decodeSync(ConversationId)(1));
		expect(Number(ROOT_CONVERSATION_ID)).toBe(1);
	});
});

describe("canonical JSON edge cases", () => {
	test("small integers, negative zero and fractions serialise exactly", () => {
		for (const value of [-3, -2, -1, 0, 1, 2, 3, -0.5, 0.5, -1e21, 1e-7]) {
			expect(canonicalJson(value)).toBe(JSON.stringify(value));
			expect(canonicalJson([value, { v: value }])).toBe(
				`[${JSON.stringify(value)},{"v":${JSON.stringify(value)}}]`,
			);
		}
		expect(canonicalJson(-0)).toBe("0");
		expect(canonicalJson({ a: -0 })).toBe('{"a":0}');
	});

	test("non-enumerable toJSON members are rejected even though key iteration skips them", () => {
		const accessor = { a: 1 };
		Object.defineProperty(accessor, "toJSON", { get: () => 1 });
		const method = { a: 1 };
		Object.defineProperty(method, "toJSON", { value: () => 1 });
		const data = { a: 1 };
		Object.defineProperty(data, "toJSON", { value: 1 });
		for (const value of [accessor, method, [accessor], { nested: method }]) {
			expect(isJsonValue(value)).toBe(false);
			expect(() => canonicalJson(value)).toThrow(CanonicalJsonError);
			expect(() => copyJson(value as unknown as JsonValue)).toThrow(CanonicalJsonError);
		}
		expect(isJsonValue(data)).toBe(true);
		expect(canonicalJson(data)).toBe('{"a":1}');
	});

	test("copies expose ordinary writable, enumerable and configurable data properties", () => {
		const copy = copyJson({ a: 1, b: [2, { c: 3 }] }) as Record<string, unknown>;
		for (const target of [copy, copy.b as object, (copy.b as unknown[])[1] as object]) {
			for (const key of Object.keys(target)) {
				expect(Object.getOwnPropertyDescriptor(target, key)).toMatchObject({
					writable: true,
					enumerable: true,
					configurable: true,
				});
			}
		}
		expect(delete copy.a).toBe(true);
		expect(Object.keys(copy)).toEqual(["b"]);
	});

	test("unexpected host errors surface as unsupported values with the original message", () => {
		const hostile = new Proxy(
			{},
			{
				getPrototypeOf() {
					throw new Error("boom");
				},
			},
		);
		const exit = Effect.runSyncExit(canonicalJsonEffect(hostile));
		expect(Exit.isFailure(exit)).toBe(true);
		const failure = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
		const error = failure?._tag === "Fail" ? (failure.error as CanonicalJsonError) : undefined;
		expect(error).toBeInstanceOf(CanonicalJsonError);
		expect(error?.code).toBe("unsupported_value");
		expect(error?.message).toBe("boom");
	});

	test("hex decoding stays exact for long inputs", () => {
		fc.assert(
			fc.property(fc.uint8Array({ minLength: 16, maxLength: 300 }), (bytes) => {
				const hex = Buffer.from(bytes).toString("hex");
				expect(Buffer.from(hexDecode(hex)).equals(Buffer.from(bytes))).toBe(true);
			}),
			{ numRuns: 100 },
		);
	});
});

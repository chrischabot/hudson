import { describe, expect, test } from "bun:test";
import {
	decodeReleaseSignature,
	generateReleaseKeyPairEd25519,
	parseTrustedReleaseKeys,
	ReleaseVerifyError,
	validateReleaseArtifactUrl,
	verifySignedAdvisoryFeed,
	verifySignedRelease,
	verifySignedReleaseFeed,
	verifySignedReleaseManifest,
} from "@hudson/protocol/release-signing";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as fc from "fast-check";
import {
	acceptNoiseResponder,
	analyzeRegexSafety,
	BpBrowserCallOutcome,
	BpCallOutcome,
	BpHelloParams,
	bpMethodNames,
	bpMethodTable,
	CompressionAbortedError,
	CompressionError,
	CompressionUnsupportedError,
	compileJsonSchema,
	compressBytes,
	createNoiseInitiator,
	DecodedLimitExceededError,
	DpopError,
	decodeBrowserFramePacket,
	decompressBytes,
	deserializeHpkePrivateKey,
	deserializeHpkePublicKey,
	deserializeMembershipCheckpoint,
	EncodedLimitExceededError,
	extractDpopAuthorization,
	generateHpkeKeyPair,
	HpkeError,
	hpkeOpen,
	jkt,
	NoiseCipherState,
	NoiseError,
	negotiateSspHello,
	normalizeDpopUri,
	openObject,
	PurchaseEnvelope,
	RpHello,
	RpRunnerUpdateParams,
	RpThreadDeliverParams,
	resolveLocalJsonPointer,
	rpMethodNames,
	rpMethodTable,
	SspHeader,
	SspHello,
	SspProtocolError,
	sspMethodNames,
	sspMethodTable,
	validateJsonSchema,
	validateJsonSchemaFormat,
	verifyDpopAccessToken,
	verifyDpopProof,
	x25519Keygen,
} from "../src/index.ts";

function isSchemaIssue(error: unknown): boolean {
	return (
		Schema.isSchemaError(error) ||
		(error instanceof Error &&
			(error.name === "SchemaError" || error.constructor.name === "SchemaError"))
	);
}

function isCompressError(error: unknown): boolean {
	return (
		error instanceof DecodedLimitExceededError ||
		error instanceof EncodedLimitExceededError ||
		error instanceof CompressionUnsupportedError ||
		error instanceof CompressionAbortedError ||
		error instanceof CompressionError
	);
}

function assertPrototypeClean(): void {
	expect(Object.prototype).not.toHaveProperty("polluted");
	expect(({} as Record<string, unknown>).polluted).toBeUndefined();
}

const protoPoisonJsonArb: fc.Arbitrary<unknown> = fc
	.oneof(
		fc.jsonValue({ maxDepth: 4 }),
		fc.constant('{"__proto__":{"polluted":true}}'),
		fc.constant('{"constructor":{"prototype":{"polluted":true}}}'),
		fc.constant(
			'{"t":"call","id":1,"method":"thread.list","params":{"__proto__":{"polluted":true}}}',
		),
	)
	.map((v) => {
		if (typeof v === "string" && v.startsWith("{")) {
			try {
				return JSON.parse(v);
			} catch {
				return v;
			}
		}
		return v;
	});

const deepNestedObjectArb = fc.integer({ min: 1, max: 96 }).map((depth) => {
	let node: Record<string, unknown> = { leaf: "x" };
	for (let i = 0; i < depth; i++) {
		node = { nested: node };
	}
	return node;
});

const fuzzValueArb = fc.oneof(protoPoisonJsonArb, deepNestedObjectArb);

describe("TEST-09 protocol decoder property fuzzing", () => {
	test("fuzzes SSP headers, hello negotiation, browser frame packets, and sspMethodTable schemas", () => {
		const decodeHeader = Schema.decodeUnknownSync(SspHeader);
		const decodeHello = Schema.decodeUnknownSync(SspHello);
		const sspParamsDecoders = sspMethodNames.map((name) =>
			Schema.decodeUnknownSync(
				sspMethodTable[name].params as unknown as Schema.Decoder<unknown, never>,
			),
		);
		const sspResultDecoders = sspMethodNames.map((name) =>
			Schema.decodeUnknownSync(
				sspMethodTable[name].result as unknown as Schema.Decoder<unknown, never>,
			),
		);

		fc.assert(
			fc.property(
				fuzzValueArb,
				fc.integer({ min: 0, max: sspMethodNames.length - 1 }),
				(input, methodIdx) => {
					for (const fn of [
						() => decodeHeader(input),
						() => decodeHello(input),
						() => sspParamsDecoders[methodIdx]?.(input),
						() => sspResultDecoders[methodIdx]?.(input),
					]) {
						try {
							fn();
						} catch (error) {
							expect(isSchemaIssue(error)).toBe(true);
						}
					}
					assertPrototypeClean();
				},
			),
			{ numRuns: 250 },
		);

		const helloArb: fc.Arbitrary<SspHello> = fc
			.record({
				t: fc.constant("hello" as const),
				protocol: fc.constantFrom(1 as const, 2 as unknown as 1),
				minor: fc.integer({ min: 0, max: 100 }),
				role: fc.constantFrom("client" as const, "daemon" as const),
				principal: fc.option(fc.string({ maxLength: 64 }), { nil: undefined }),
				epoch: fc.option(fc.string({ maxLength: 64 }), { nil: undefined }),
				features: fc.array(fc.string({ maxLength: 32 }), { maxLength: 16 }),
				compression: fc.array(fc.string({ maxLength: 16 }), { maxLength: 8 }),
				calls: fc.integer({ min: 0, max: 1000 }),
				limits: fc.record({
					message: fc.integer({ min: 0, max: 10_000_000 }),
					decoded: fc.integer({ min: 0, max: 10_000_000 }),
				}),
				time: fc.integer({ min: 0, max: 2_000_000_000_000 }),
				auth: fc.option(fc.string({ maxLength: 64 }), { nil: undefined }),
			})
			.map((raw) => ({
				t: raw.t,
				protocol: raw.protocol,
				minor: raw.minor,
				role: raw.role,
				features: raw.features,
				compression: raw.compression,
				calls: raw.calls,
				limits: raw.limits,
				time: raw.time,
				...(raw.principal !== undefined ? { principal: raw.principal } : {}),
				...(raw.epoch !== undefined ? { epoch: raw.epoch } : {}),
				...(raw.auth !== undefined ? { auth: raw.auth } : {}),
			}));

		const localHello: SspHello = {
			t: "hello",
			protocol: 1,
			minor: 0,
			role: "daemon",
			epoch: "AAAAAAAAAAAAAAAAAAAAAA",
			features: ["zstd"],
			compression: ["zstd", "deflate-raw"],
			calls: 16,
			limits: { message: 65_536, decoded: 262_144 },
			time: 1_700_000_000_000,
		};

		fc.assert(
			fc.property(helloArb, fc.boolean(), fc.string({ maxLength: 32 }), (peer, unix, token) => {
				const out = negotiateSspHello(
					localHello,
					peer,
					unix ? { kind: "unix", token } : { kind: "ssh" },
				);
				expect(typeof out.ok).toBe("boolean");
			}),
			{ numRuns: 200 },
		);

		fc.assert(
			fc.property(fc.uint8Array({ minLength: 0, maxLength: 4096 }), (bytes) => {
				try {
					decodeBrowserFramePacket(bytes);
				} catch (error) {
					expect(error).toBeInstanceOf(SspProtocolError);
				}
			}),
			{ numRuns: 250 },
		);
	});

	test("fuzzes RP and BP envelopes and method tables", () => {
		const rpDecoders = [
			Schema.decodeUnknownSync(RpHello),
			Schema.decodeUnknownSync(RpThreadDeliverParams),
			Schema.decodeUnknownSync(RpRunnerUpdateParams),
		];
		const rpParamDecoders = rpMethodNames
			.map((name) => rpMethodTable[name as keyof typeof rpMethodTable]?.params)
			.filter((schema): schema is NonNullable<typeof schema> => schema !== undefined)
			.map((schema) =>
				Schema.decodeUnknownSync(schema as unknown as Schema.Decoder<unknown, never>),
			);
		const rpResultDecoders = rpMethodNames
			.map((name) => rpMethodTable[name as keyof typeof rpMethodTable]?.result)
			.filter((schema): schema is NonNullable<typeof schema> => schema !== undefined)
			.map((schema) =>
				Schema.decodeUnknownSync(schema as unknown as Schema.Decoder<unknown, never>),
			);

		const bpDecoders = [
			Schema.decodeUnknownSync(BpHelloParams),
			Schema.decodeUnknownSync(BpCallOutcome),
			Schema.decodeUnknownSync(BpBrowserCallOutcome),
			Schema.decodeUnknownSync(PurchaseEnvelope),
		];
		const bpParamDecoders = bpMethodNames.map((name) =>
			Schema.decodeUnknownSync(
				bpMethodTable[name].params as unknown as Schema.Decoder<unknown, never>,
			),
		);
		const bpResultDecoders = bpMethodNames.map((name) =>
			Schema.decodeUnknownSync(
				bpMethodTable[name].result as unknown as Schema.Decoder<unknown, never>,
			),
		);

		fc.assert(
			fc.property(fuzzValueArb, fc.integer({ min: 0, max: 1000 }), (input, idx) => {
				for (const dec of rpDecoders) {
					try {
						dec(input);
					} catch (error) {
						expect(isSchemaIssue(error)).toBe(true);
					}
				}
				for (const dec of [
					rpParamDecoders[idx % rpParamDecoders.length],
					rpResultDecoders[idx % rpResultDecoders.length],
				]) {
					try {
						dec?.(input);
					} catch (error) {
						expect(isSchemaIssue(error)).toBe(true);
					}
				}
				for (const dec of bpDecoders) {
					try {
						dec(input);
					} catch (error) {
						expect(isSchemaIssue(error)).toBe(true);
					}
				}
				for (const dec of [
					bpParamDecoders[idx % bpParamDecoders.length],
					bpResultDecoders[idx % bpResultDecoders.length],
				]) {
					try {
						dec?.(input);
					} catch (error) {
						expect(isSchemaIssue(error)).toBe(true);
					}
				}
				assertPrototypeClean();
			}),
			{ numRuns: 250 },
		);
	});

	test("fuzzes json-schema-runtime with deep/cyclic/ReDoS untrusted schemas in bounded time", () => {
		const startMs = performance.now();
		const hostilePatternArb = fc.oneof(
			fc.string({ maxLength: 1536 }),
			fc.constantFrom(
				"(a+)+$",
				"([a-zA-Z]+)*$",
				"(a|aa)+$",
				"(?=a+)a",
				"((((((((((((((((((a))))))))))))))))))",
				"a{100000}",
				"[unterminated",
				"\\",
				"\\1",
			),
		);

		fc.assert(
			fc.property(hostilePatternArb, fc.string({ maxLength: 512 }), (pattern, candidate) => {
				const safety = analyzeRegexSafety(pattern);
				expect(typeof safety.safe).toBe("boolean");
				const compiled = compileJsonSchema({ type: "string", pattern });
				expect(typeof compiled.ok).toBe("boolean");
				const result = compiled.validate(candidate);
				expect(typeof result.ok).toBe("boolean");
			}),
			{ numRuns: 250 },
		);

		const schemaArb = fc.oneof(
			fuzzValueArb,
			fc.constant({ $ref: "#" }),
			fc.constant({
				$defs: { node: { type: "object", properties: { next: { $ref: "#/$defs/node" } } } },
				$ref: "#/$defs/node",
			}),
			fc.record({
				type: fc.constantFrom("object", "array", "string", "number", "integer", "boolean"),
				minLength: fc.integer({ min: -5, max: 100_000_000 }),
				maxItems: fc.integer({ min: -5, max: 100_000_000 }),
				format: fc.constantFrom("email", "uri", "uuid", "ipv4", "ipv6", "date-time", "hostname"),
				properties: fc.constant(
					JSON.parse('{"__proto__":{"type":"string"},"constructor":{"type":"number"}}'),
				),
			}),
		);

		fc.assert(
			fc.property(
				schemaArb,
				fuzzValueArb,
				fc.string({ maxLength: 128 }),
				(schema, value, pointer) => {
					const compiled = compileJsonSchema(schema);
					expect(typeof compiled.ok).toBe("boolean");
					const res = validateJsonSchema(schema, value, { coerce: true, assertFormats: true });
					expect(typeof res.ok).toBe("boolean");
					const ptr = resolveLocalJsonPointer(schema, pointer);
					expect(typeof ptr.ok).toBe("boolean");
					if (typeof value === "string") {
						expect(typeof validateJsonSchemaFormat("email", value)).toBe("boolean");
					}
					assertPrototypeClean();
				},
			),
			{ numRuns: 200 },
		);
		expect(performance.now() - startMs).toBeLessThan(3000);
	});

	test("fuzzes compress.ts malformed streams and decompression bomb bounds", async () => {
		const algArb = fc.constantFrom<"deflate-raw" | "gzip" | "zstd">("deflate-raw", "gzip", "zstd");
		await fc.assert(
			fc.asyncProperty(
				algArb,
				fc.uint8Array({ minLength: 0, maxLength: 4096 }),
				async (alg, raw) => {
					const exit = await Effect.runPromiseExit(
						decompressBytes(raw, alg, { maxDecodedBytes: 512, maxEncodedBytes: 4096 }),
					);
					if (exit._tag === "Failure") {
						const err = exit.cause;
						expect(err.reasons.every((r) => r._tag !== "Fail" || isCompressError(r.error))).toBe(
							true,
						);
					}
				},
			),
			{ numRuns: 150 },
		);

		for (const alg of ["deflate-raw", "gzip", "zstd"] as const) {
			const bomb = await Effect.runPromise(compressBytes(new Uint8Array(32 * 1024), alg));
			const exit = await Effect.runPromiseExit(
				decompressBytes(bomb, alg, { maxDecodedBytes: 128 }),
			);
			expect(exit._tag).toBe("Failure");
			if (exit._tag === "Failure") {
				const failReason = exit.cause.reasons.find((r) => r._tag === "Fail");
				expect(
					failReason?._tag === "Fail" && failReason.error instanceof DecodedLimitExceededError,
				).toBe(true);
			}
		}
	});

	test("fuzzes noise, dpop, hpke, and release-signing decoders", async () => {
		const key = new Uint8Array(32);
		key[0] = 7;

		const staticPair = x25519Keygen();
		await fc.assert(
			fc.asyncProperty(
				fc.uint8Array({ minLength: 0, maxLength: 512 }),
				fuzzValueArb,
				async (bytes, rawCheckpoint) => {
					const cipher = await NoiseCipherState.fromKeyBytes(key);
					let caught: unknown;
					try {
						await cipher.open(bytes);
					} catch (error) {
						caught = error;
					}
					expect(caught).toBeInstanceOf(NoiseError);
					expect(deserializeMembershipCheckpoint(rawCheckpoint, "genesis-1")).toBeUndefined();
					const initExit = await Effect.runPromiseExit(
						createNoiseInitiator({ staticKey: staticPair, responderStaticPublicKey: bytes }),
					);
					if (initExit._tag === "Failure") {
						const failReason = initExit.cause.reasons.find((r) => r._tag === "Fail");
						expect(failReason?._tag === "Fail" && failReason.error instanceof NoiseError).toBe(
							true,
						);
					}
					const respExit = await Effect.runPromiseExit(
						acceptNoiseResponder({ staticKey: staticPair, message1: bytes }),
					);
					if (respExit._tag === "Failure") {
						const failReason = respExit.cause.reasons.find((r) => r._tag === "Fail");
						expect(failReason?._tag === "Fail" && failReason.error instanceof NoiseError).toBe(
							true,
						);
					}
				},
			),
			{ numRuns: 80 },
		);

		await fc.assert(
			fc.asyncProperty(
				fc.string({ maxLength: 256 }),
				fc.string({ maxLength: 256 }),
				fuzzValueArb,
				async (proof, uri, jwkCandidate) => {
					expect(() => extractDpopAuthorization(proof)).not.toThrow();
					try {
						normalizeDpopUri(uri);
					} catch (error) {
						expect(error).toBeInstanceOf(DpopError);
					}
					try {
						jkt(jwkCandidate as never);
					} catch (error) {
						expect(error).toBeInstanceOf(DpopError);
					}
					const proofExit = await Effect.runPromiseExit(
						verifyDpopProof({
							proof,
							request: { method: "POST", url: "https://example.com/token" },
						}),
					);
					expect(proofExit._tag).toBe("Failure");
					const tokenExit = await Effect.runPromiseExit(
						verifyDpopAccessToken({
							token: proof,
							issuer: "https://issuer.example",
							resolveKey: () => Effect.succeed(undefined),
						}),
					);
					expect(tokenExit._tag).toBe("Failure");
					assertPrototypeClean();
				},
			),
			{ numRuns: 100 },
		);

		const pair = await Effect.runPromise(generateHpkeKeyPair("p256"));
		await fc.assert(
			fc.asyncProperty(
				fc.uint8Array({ minLength: 0, maxLength: 256 }),
				fc.uint8Array({ minLength: 0, maxLength: 256 }),
				fc.constantFrom("p256" as const, "x25519" as const),
				async (enc, ct, kem) => {
					const hpkeEffects: readonly Effect.Effect<unknown, HpkeError>[] = [
						deserializeHpkePublicKey(enc, kem),
						deserializeHpkePrivateKey(enc, kem),
						hpkeOpen({ recipientKey: pair.privateKey, info: "test", box: { enc, ciphertext: ct } }),
						openObject({ key, sealed: ct, aead: "chacha20-poly1305" }),
					];
					for (const eff of hpkeEffects) {
						const exit = await Effect.runPromiseExit(eff);
						if (exit._tag === "Failure") {
							const failReason = exit.cause.reasons.find((r) => r._tag === "Fail");
							expect(failReason?._tag === "Fail" && failReason.error instanceof HpkeError).toBe(
								true,
							);
						}
					}
				},
			),
			{ numRuns: 80 },
		);

		const releaseKeys = await generateReleaseKeyPairEd25519();
		const trusted = [{ keyId: releaseKeys.keyId, publicKey: releaseKeys.publicKey }];
		await fc.assert(
			fc.asyncProperty(
				fuzzValueArb,
				fc.uint8Array({ minLength: 0, maxLength: 128 }),
				fc.string({ maxLength: 160 }),
				async (payload, sig, urlOrText) => {
					try {
						decodeReleaseSignature(urlOrText);
					} catch (error) {
						expect(error).toBeInstanceOf(Error);
					}
					try {
						parseTrustedReleaseKeys(urlOrText);
					} catch (error) {
						expect(error).toBeInstanceOf(Error);
					}
					const releaseEffects: readonly Effect.Effect<unknown, ReleaseVerifyError>[] = [
						validateReleaseArtifactUrl(urlOrText, "https://releases.example.com"),
						verifySignedReleaseFeed({
							feed: payload,
							signature: sig,
							trustedPublicKeys: trusted,
							expectedChannel: "stable",
						}),
						verifySignedAdvisoryFeed({
							advisories: payload,
							signature: sig,
							trustedPublicKeys: trusted,
						}),
						verifySignedReleaseManifest({
							manifest: payload,
							signature: sig,
							trustedPublicKeys: trusted,
							expectedChannel: "stable",
						}),
						verifySignedRelease({
							manifest: payload,
							signature: sig,
							trustedPublicKeys: trusted,
							expectedChannel: "stable",
							currentVersion: "0.1.0",
							target: "darwin-arm64",
							bundleBytes: sig,
						}),
					];
					for (const eff of releaseEffects) {
						const exit = await Effect.runPromiseExit(eff);
						expect(exit._tag).toBe("Failure");
						if (exit._tag === "Failure") {
							const failReason = exit.cause.reasons.find((r) => r._tag === "Fail");
							expect(
								failReason?._tag === "Fail" && failReason.error instanceof ReleaseVerifyError,
							).toBe(true);
						}
					}
					assertPrototypeClean();
				},
			),
			{ numRuns: 80 },
		);
	});
});

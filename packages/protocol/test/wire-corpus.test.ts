import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign as nodeSign } from "node:crypto";
import {
	type ArbiterOp,
	type ArbiterState,
	acceptNoiseResponder,
	allUserVisibleCodes,
	applyArbiterOp,
	applyImmutable,
	applyKeeperOp,
	arbiterCasKey,
	type BodyEncoding,
	BpCapabilityCard,
	type BrowserFramePacket,
	buildNoisePrologue,
	CompressionAbortedError,
	CompressionError,
	CryptoError,
	checkCatalogueSchema,
	clientBehaviour,
	compileJsonSchema,
	compressBytes,
	createDpopProof,
	createGenesisEntry,
	createNextMembershipEntry,
	createNoiseInitiator,
	createWebAuthnPasskeyAssertion,
	DELTA_CODEC_VERSION,
	DecodedLimitExceededError,
	type DeltaBatch,
	DeltaCodecError,
	DeltaInvalidPermutationError,
	DeltaInvalidTrimBoundaryError,
	DeltaPathError,
	type DpopError,
	decodeBrowserFramePacket,
	decodeDeltaBatch,
	decodeEnvelope,
	decodeHubBinaryFrame,
	decodeHubControl,
	decodeHubDataFrame,
	decodeToolsProxyPayload,
	decompressBytes,
	decompressStream,
	derivedKey,
	diffRevisions,
	encodeBrowserFramePacket,
	encodeDeltaBatch,
	encodeFramedEnvelope,
	encodeHubBinaryFrame,
	encodeHubControl,
	encodeHubDataFrame,
	encodeToolsProxyFrame,
	ForwardedHubControlFrame,
	FrameDecoder,
	FramedEnvelopeDecoder,
	generateHpkeKeyPair,
	HarnessErrorSummarySchema,
	HPKE_P256_ENC_BYTES,
	HpkeError,
	HubControlFrame,
	HubProtocolError,
	hpkeOpen,
	hpkeSeal,
	isCanonicalLowS,
	jwkThumbprint,
	type KeeperMachineState,
	MAX_JSON_SCHEMA_DEPTH,
	MEMBERSHIP_WAITING_PERIOD_SECONDS,
	MembershipError,
	ModelSelectionRequestSchema,
	ModelSelectionSchema,
	makeInMemoryDpopReplayStore,
	membershipEntryHash,
	NoiseError,
	negotiateSspHello,
	normalizeModelSelection,
	openChunkedStream,
	openEffectStream,
	openScopedNoiseInitiator,
	openScopedNoiseResponder,
	openVerifiedMembershipHistory,
	PROJECT_REFUSAL_CODES,
	ProtocolCodecError,
	ProtocolFrameError,
	p256Keygen,
	p256Sign,
	packTranscriptPage,
	protocolCodes,
	RpHello,
	relayHubDataFrame,
	rpMethodTable,
	SSP_ERROR_CODES,
	SspBrowserInputParams,
	type SspHello,
	SspThreadEntriesResult,
	SspThreadRenameParams,
	sealChunkedStream,
	sealEffectStream,
	serializeMembershipCheckpoint,
	signMembershipEntry,
	sspMethodTable,
	supportedCompressionAlgorithms,
	ThreadHarnessSummarySchema,
	ToolsProxyFrameReader,
	ToolsProxyProtocolError,
	type TrialJournalEntry,
	validateJsonSchema,
	verifyDpopProof,
	type WireHeader,
	x25519Keygen,
} from "@hudson/protocol";
import {
	base64UrlDecode,
	base64UrlEncode,
	ed25519Verify,
	randomBytes,
	signatureToDer,
} from "@hudson/protocol/crypto";
import { base64UrlDecode as decodeBase64UrlFromEncoding } from "@hudson/protocol/encoding";
import { transitionTrialJournal } from "@hudson/protocol/release";
import {
	decodeReleaseSignature,
	ED25519_JWK_X_RE,
	generateReleaseKeyPairEd25519,
	importTrustedEd25519PublicKey,
	parseTrustedReleaseKeys,
	signReleaseManifestEd25519,
	verifySignedReleaseManifest,
} from "@hudson/protocol/release-signing";
import { args, openEnum, stored, toToolJsonSchema } from "@hudson/protocol/schema";
import {
	attachPasskeyAssertion,
	verifyMembershipChain,
	verifyMembershipEntrySignature,
} from "@hudson/protocol/trust";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as fc from "fast-check";

const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

function toOffsetBufferView(
	bytes: Uint8Array,
	prefixLen = 13,
	suffixLen = 7,
): Uint8Array<ArrayBuffer> {
	const backing = new ArrayBuffer(prefixLen + bytes.byteLength + suffixLen);
	const full = new Uint8Array(backing);
	full.fill(0xa5);
	full.set(bytes, prefixLen);
	return full.subarray(prefixLen, prefixLen + bytes.byteLength);
}

function toNodeBufferOffsetView(bytes: Uint8Array, prefixLen = 9): Buffer {
	const raw = Buffer.alloc(prefixLen + bytes.byteLength + 5, 0x5c);
	raw.set(bytes, prefixLen);
	return raw.subarray(prefixLen, prefixLen + bytes.byteLength);
}

function flipToHighS(rawSig: Uint8Array): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(64);
	out.set(rawSig);
	let s = 0n;
	for (let i = 32; i < 64; i++) {
		s = (s << 8n) | BigInt(out[i] ?? 0);
	}
	let flipped = P256_ORDER - s;
	for (let i = 63; i >= 32; i--) {
		out[i] = Number(flipped & 0xffn);
		flipped >>= 8n;
	}
	return out;
}

function isDeclaredDeltaError(error: unknown): boolean {
	return (
		error instanceof DeltaCodecError ||
		error instanceof DeltaPathError ||
		error instanceof DeltaInvalidTrimBoundaryError ||
		error instanceof DeltaInvalidPermutationError
	);
}

const jsonScalarArb = fc.oneof(
	fc.constant(null),
	fc.boolean(),
	fc.integer({ min: -100_000, max: 100_000 }),
	fc
		.double({ min: -1e6, max: 1e6, noNaN: true, noDefaultInfinity: true })
		.map((n) => (Object.is(n, -0) ? 0 : n)),
	fc.oneof(
		fc.string({ maxLength: 32 }),
		fc.constantFrom("hello", "😀🎉", "alpha😀beta", "prefix-🚀-suffix", ""),
	),
);

const safeKeyArb = fc
	.string({ minLength: 1, maxLength: 12 })
	.filter((k) => k !== "__proto__" && k !== "constructor" && k !== "prototype");

const jsonDocArb: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
	tree: fc.oneof(
		{ maxDepth: 4 },
		jsonScalarArb,
		fc.array(tie("tree"), { maxLength: 6 }),
		fc.dictionary(safeKeyArb, tie("tree"), { maxKeys: 6 }),
	),
})).tree;

const wireHeaderArb: fc.Arbitrary<WireHeader> = fc.dictionary(
	safeKeyArb,
	fc.oneof(
		fc.string({ maxLength: 24 }),
		fc.integer({ min: -1000, max: 1000 }),
		fc.boolean(),
		fc.constant(null),
	),
	{ maxKeys: 6 },
);

describe("Wire Corpora & Decoder Fuzzing", () => {
	test("spawn request wire values round-trip into canonical persisted model policies", () => {
		for (const [wire, expected] of [
			[
				{ model_family: "vision" },
				{ family: "vision", cost_class: "standard", allow_fallback: false },
			],
			[
				{ model_family: "pro", model_class: "deep", allow_fallback: true },
				{ family: "pro", cost_class: "deep", allow_fallback: true },
			],
			[
				{ model_family: "codex", model_class: "default" },
				{ family: "codex", cost_class: "standard", allow_fallback: false },
			],
			[
				{ model_family: "mini", model_class: "fast" },
				{ family: "mini", cost_class: "utility", allow_fallback: false },
			],
			[{}, { cost_class: "standard", allow_fallback: true }],
		] as const) {
			const selection = normalizeModelSelection(
				Schema.decodeUnknownSync(ModelSelectionRequestSchema)(wire),
			);
			expect(Schema.encodeSync(ModelSelectionSchema)(selection)).toEqual(expected);
			expect(
				Schema.decodeUnknownSync(ModelSelectionSchema)(JSON.parse(JSON.stringify(expected))),
			).toEqual(selection);
		}
		for (const malformed of [
			{ model_family: "standard" },
			{ model_class: "vision" },
			{ allow_fallback: "false" },
		]) {
			expect(() => Schema.decodeUnknownSync(ModelSelectionRequestSchema)(malformed)).toThrow();
		}
	});

	test("fuzzes FrameDecoder, FramedEnvelopeDecoder, decodeEnvelope, decodeDeltaBatch, decodeHubDataFrame, decodeHubControl, and decodeToolsProxyPayload with total typed termination", () => {
		fc.assert(
			fc.property(fc.uint8Array({ minLength: 0, maxLength: 256 }), (raw) => {
				const offsetView = toOffsetBufferView(raw);
				const nodeView = toNodeBufferOffsetView(raw);

				for (const view of [offsetView, nodeView]) {
					try {
						const decoder = new FrameDecoder(1024);
						decoder.push(view as Uint8Array<ArrayBuffer>, () => {});
						decoder.finish();
					} catch (error) {
						expect(error).toBeInstanceOf(ProtocolFrameError);
					}

					try {
						const decoder = new FrameDecoder(1024);
						for (let i = 0; i < view.byteLength; i++) {
							decoder.push(view.subarray(i, i + 1) as Uint8Array<ArrayBuffer>, () => {});
						}
						decoder.finish();
					} catch (error) {
						expect(error).toBeInstanceOf(ProtocolFrameError);
					}

					try {
						const envDecoder = new FramedEnvelopeDecoder();
						envDecoder.push(view as Uint8Array<ArrayBuffer>, () => {});
						envDecoder.finish();
					} catch (error) {
						expect(error instanceof ProtocolFrameError || error instanceof ProtocolCodecError).toBe(
							true,
						);
					}

					try {
						decodeEnvelope(view as Uint8Array<ArrayBuffer>);
					} catch (error) {
						expect(error).toBeInstanceOf(ProtocolCodecError);
					}

					try {
						decodeDeltaBatch(view);
					} catch (error) {
						expect(isDeclaredDeltaError(error)).toBe(true);
					}

					try {
						decodeHubDataFrame(view);
					} catch (error) {
						expect(error).toBeInstanceOf(HubProtocolError);
					}

					try {
						decodeHubBinaryFrame(view, "toHub");
					} catch (error) {
						expect(error).toBeInstanceOf(HubProtocolError);
					}

					try {
						decodeToolsProxyPayload(view, 4096);
					} catch (error) {
						expect(error).toBeInstanceOf(ToolsProxyProtocolError);
					}

					try {
						const tpReader = new ToolsProxyFrameReader(4096);
						for (let i = 0; i < view.byteLength; i++) {
							tpReader.push(view.subarray(i, i + 1));
						}
						tpReader.assertCleanEof();
					} catch (error) {
						expect(error).toBeInstanceOf(ToolsProxyProtocolError);
					}
				}
			}),
			{ numRuns: 150 },
		);

		fc.assert(
			fc.property(fc.string({ maxLength: 200 }), (rawText) => {
				try {
					decodeHubControl(rawText);
				} catch (error) {
					expect(error).toBeInstanceOf(HubProtocolError);
				}
			}),
			{ numRuns: 150 },
		);
	});

	test("lossless encode-decode roundtrip across coalesced frames, 1-byte chunks, and nonzero-offset Buffer views", () => {
		const encodingArb = fc.constantFrom<BodyEncoding>("none", "deflate-raw", "zstd");
		const messageArb = fc.record({
			header: wireHeaderArb,
			body: fc.uint8Array({ maxLength: 128 }),
			encoding: encodingArb,
		});

		fc.assert(
			fc.property(fc.array(messageArb, { minLength: 1, maxLength: 8 }), (messages) => {
				const encodedFrames = messages.map((m) =>
					encodeFramedEnvelope(m.header, m.body, m.encoding),
				);
				const totalLen = encodedFrames.reduce((acc, f) => acc + f.byteLength, 0);
				const coalesced = new Uint8Array(totalLen);
				let offset = 0;
				for (const frame of encodedFrames) {
					coalesced.set(frame, offset);
					offset += frame.byteLength;
				}

				const coalescedOffsetView = toOffsetBufferView(coalesced, 17, 11);
				const viaFrameDecoder: Array<{
					header: WireHeader;
					body: Uint8Array;
					encoding: BodyEncoding;
				}> = [];
				const frameDecoder = new FrameDecoder();
				frameDecoder.push(coalescedOffsetView, (rawFrame) => {
					const env = decodeEnvelope(rawFrame);
					viaFrameDecoder.push({
						header: env.header,
						body: env.body.slice(),
						encoding: env.encoding,
					});
				});
				frameDecoder.finish();

				const viaByteSplit: Array<{
					header: WireHeader;
					body: Uint8Array;
					encoding: BodyEncoding;
				}> = [];
				const envDecoder = new FramedEnvelopeDecoder();
				for (let i = 0; i < coalescedOffsetView.byteLength; i++) {
					envDecoder.push(coalescedOffsetView.subarray(i, i + 1), (env) => {
						viaByteSplit.push({
							header: env.header,
							body: env.body.slice(),
							encoding: env.encoding,
						});
					});
				}
				envDecoder.finish();

				expect(viaFrameDecoder.length).toBe(messages.length);
				expect(viaByteSplit.length).toBe(messages.length);
				for (let i = 0; i < messages.length; i++) {
					const expected = messages[i];
					const fromFrame = viaFrameDecoder[i];
					const fromSplit = viaByteSplit[i];
					expect(fromFrame?.header).toEqual(expected?.header);
					expect(fromFrame?.encoding).toBe(expected?.encoding);
					expect(fromFrame?.body).toEqual(expected?.body);
					expect(fromSplit?.header).toEqual(expected?.header);
					expect(fromSplit?.encoding).toBe(expected?.encoding);
					expect(fromSplit?.body).toEqual(expected?.body);
				}
			}),
			{ numRuns: 60 },
		);

		fc.assert(
			fc.property(
				fc.integer({ min: 0, max: 127 }),
				fc.uint8Array({ maxLength: 256 }),
				(rid, record) => {
					const encoded = encodeHubDataFrame(rid, record);
					const offsetView = toNodeBufferOffsetView(encoded, 11);
					const decoded = decodeHubDataFrame(offsetView);
					expect(decoded.kind).toBe("DATA");
					expect(decoded.rid).toBe(rid);
					expect(Uint8Array.from(decoded.record)).toEqual(record);
				},
			),
			{ numRuns: 80 },
		);

		const toolsFrame = encodeToolsProxyFrame({
			_tag: "StreamData",
			header: { requestId: "req_1", streamId: "str_1", seq: 0, eof: true },
			body: Uint8Array.from([1, 2, 3, 4, 5]),
		});
		const reader = new ToolsProxyFrameReader();
		const received = [];
		const offsetTools = toNodeBufferOffsetView(toolsFrame, 7);
		for (let i = 0; i < offsetTools.byteLength; i++) {
			received.push(...reader.push(offsetTools.subarray(i, i + 1)));
		}
		reader.assertCleanEof();
		expect(received.length).toBe(1);
		expect(received[0]?._tag).toBe("StreamData");
		if (received[0]?._tag === "StreamData") {
			expect(Uint8Array.from(received[0].body)).toEqual(Uint8Array.from([1, 2, 3, 4, 5]));
		}
	});
});

describe("DeltaCodec Golden Vectors & Full-State Randomized Oracle", () => {
	test("verifies golden vectors for all 7 delta opcodes and wire tuple encoding", () => {
		const vectors: readonly {
			readonly label: string;
			readonly before: unknown;
			readonly batch: DeltaBatch;
			readonly expected: unknown;
		}[] = [
			{
				label: "replace-root",
				before: { old: 1 },
				batch: {
					v: DELTA_CODEC_VERSION,
					baseRev: 0,
					fromRev: 0,
					toRev: 1,
					pathTable: [],
					ops: [{ op: "r", value: { fresh: true } }],
				},
				expected: { fresh: true },
			},
			{
				label: "set-and-delete",
				before: { a: 1, b: 2 },
				batch: {
					v: DELTA_CODEC_VERSION,
					baseRev: 0,
					fromRev: 1,
					toRev: 2,
					pathTable: [["a"], ["b"], ["c"]],
					ops: [
						{ op: "d", path: 0 },
						{ op: "s", path: 2, value: [10, 20] },
					],
				},
				expected: { b: 2, c: [10, 20] },
			},
			{
				label: "append-and-trim-text",
				before: { log: "😀hello" },
				batch: {
					v: DELTA_CODEC_VERSION,
					baseRev: 0,
					fromRev: 2,
					toRev: 3,
					pathTable: [["log"]],
					ops: [
						{ op: "t", path: 0, count: 2 },
						{ op: "a", path: 0, text: " world!" },
					],
				},
				expected: { log: "hello world!" },
			},
			{
				label: "splice-and-reorder",
				before: { items: ["a", "b", "c"] },
				batch: {
					v: DELTA_CODEC_VERSION,
					baseRev: 0,
					fromRev: 3,
					toRev: 4,
					pathTable: [["items"]],
					ops: [
						{ op: "p", path: 0, index: 1, deleteCount: 1, items: ["x", "y"] },
						{ op: "m", path: 0, order: [3, 2, 1, 0] },
					],
				},
				expected: { items: ["c", "y", "x", "a"] },
			},
		];

		for (const vec of vectors) {
			const encoded = encodeDeltaBatch(vec.batch);
			const decoded = decodeDeltaBatch(toOffsetBufferView(encoded, 5, 3));
			expect(decoded).toEqual(vec.batch);
			const after = applyImmutable(vec.before, decoded);
			expect(after).toEqual(vec.expected);
		}
	});

	test("full-state randomized oracle across multi-revision chains, independent decoders, and late joiners", () => {
		fc.assert(
			fc.property(fc.array(jsonDocArb, { minLength: 2, maxLength: 6 }), (revisions) => {
				const baseState = structuredClone(revisions[0]);
				let liveState: unknown = structuredClone(revisions[0]);
				const wireBatches: Uint8Array[] = [];

				for (let rev = 1; rev < revisions.length; rev++) {
					const prev = revisions[rev - 1];
					const next = revisions[rev];
					const batch = diffRevisions(prev, next, { baseRev: 0, fromRev: rev - 1, toRev: rev });
					const wire = encodeDeltaBatch(batch);
					wireBatches.push(wire);
					const decodedLive = decodeDeltaBatch(toOffsetBufferView(wire, 7, 5));
					liveState = applyImmutable(liveState, decodedLive);
					expect(liveState).toEqual(next);
				}

				const midIdx = Math.floor(revisions.length / 2);
				let lateJoinerState: unknown = structuredClone(revisions[midIdx]);
				for (let i = midIdx; i < wireBatches.length; i++) {
					const wire = wireBatches[i];
					expect(wire).toBeDefined();
					if (wire) {
						lateJoinerState = applyImmutable(lateJoinerState, decodeDeltaBatch(wire));
					}
				}
				expect(lateJoinerState).toEqual(revisions[revisions.length - 1]);
				expect(revisions[0]).toEqual(baseState);
			}),
			{ numRuns: 100 },
		);
	});

	test("enforces TrimPrefix UTF-16 surrogate safety, rejects toJSON/non-JSON values, and enforces fromRev < toRev", () => {
		const splitSurrogateBatch: DeltaBatch = {
			v: DELTA_CODEC_VERSION,
			baseRev: 0,
			fromRev: 0,
			toRev: 1,
			pathTable: [["text"]],
			ops: [{ op: "t", path: 0, count: 1 }],
		};
		expect(() => applyImmutable({ text: "😀ok" }, splitSurrogateBatch)).toThrow(
			DeltaInvalidTrimBoundaryError,
		);

		const prevSurrogate = { text: "😀tail-content-long-enough" };
		const nextSurrogate = { text: "tail-content-long-enough" };
		const diffSurrogate = diffRevisions(prevSurrogate, nextSurrogate, {
			baseRev: 0,
			fromRev: 0,
			toRev: 1,
		});
		expect(
			applyImmutable(prevSurrogate, decodeDeltaBatch(encodeDeltaBatch(diffSurrogate))),
		).toEqual(nextSurrogate);

		const withOwnToJson = { a: 1, toJSON: () => ({ a: 2 }) };
		const withProtoToJson = Object.assign(Object.create({ toJSON: () => ({}) }), { a: 1 });
		const cyclic: Record<string, unknown> = {};
		cyclic.self = cyclic;
		const sparse: unknown[] = [];
		sparse[2] = "x";

		for (const bad of [
			withOwnToJson,
			withProtoToJson,
			cyclic,
			sparse,
			{ bad: undefined },
			{ bad: Number.NaN },
			{ bad: Number.POSITIVE_INFINITY },
			{ bad: "\ud800" },
			{ [Symbol("k")]: 1 },
		]) {
			expect(() => diffRevisions({}, bad, { baseRev: 0, fromRev: 0, toRev: 1 })).toThrow(
				DeltaCodecError,
			);
		}

		expect(() => diffRevisions({ a: 1 }, { a: 2 }, { baseRev: 0, fromRev: 3, toRev: 3 })).toThrow(
			DeltaCodecError,
		);
		expect(() => diffRevisions({ a: 1 }, { a: 2 }, { baseRev: 0, fromRev: 4, toRev: 3 })).toThrow(
			DeltaCodecError,
		);
		expect(() => diffRevisions({ a: 1 }, { a: 1 }, { baseRev: 5, fromRev: 4, toRev: 4 })).toThrow(
			DeltaCodecError,
		);

		const unchanged = diffRevisions({ a: 1 }, { a: 1 }, { baseRev: 0, fromRev: 3, toRev: 3 });
		expect(unchanged.ops.length).toBe(0);
	});
});

describe("Bounded Streaming Compression & Cancellation", () => {
	test("halts 10 MiB zero zip-bomb under 4,096 B ceiling, rejects truncation & trailing bytes, supports reruns, and surfaces CompressionAbortedError across deflate-raw, gzip, zstd", async () => {
		const algorithms = supportedCompressionAlgorithms();
		expect(algorithms).toContain("deflate-raw");
		expect(algorithms).toContain("gzip");
		expect(algorithms).toContain("zstd");

		const bombPlaintext = new Uint8Array(10 * 1024 * 1024);
		const samplePayload = new TextEncoder().encode(
			JSON.stringify({ kind: "delta", items: Array.from({ length: 120 }, (_, i) => `row-${i}`) }),
		);

		for (const alg of algorithms) {
			const bombCompressed = await Effect.runPromise(
				compressBytes(bombPlaintext, alg, { maxEncodedBytes: 2 * 1024 * 1024 }),
			);

			const bytesExit = await Effect.runPromiseExit(
				decompressBytes(bombCompressed, alg, { maxDecodedBytes: 4096 }),
			);
			expect(Exit.isFailure(bytesExit)).toBe(true);
			if (Exit.isFailure(bytesExit)) {
				const err = Cause.findErrorOption(bytesExit.cause);
				expect(Option.isSome(err)).toBe(true);
				if (Option.isSome(err)) {
					expect(err.value).toBeInstanceOf(DecodedLimitExceededError);
					expect((err.value as DecodedLimitExceededError).limit).toBe(4096);
				}
			}

			let streamedBytes = 0;
			const streamExit = await Effect.runPromiseExit(
				Stream.runForEach(
					decompressStream(bombCompressed, alg, { maxDecodedBytes: 4096 }),
					(chunk) =>
						Effect.sync(() => {
							streamedBytes += chunk.byteLength;
						}),
				),
			);
			expect(Exit.isFailure(streamExit)).toBe(true);
			expect(streamedBytes).toBeLessThanOrEqual(4096);
			if (Exit.isFailure(streamExit)) {
				const err = Cause.findErrorOption(streamExit.cause);
				expect(Option.isSome(err) && err.value instanceof DecodedLimitExceededError).toBe(true);
			}

			const compressedSample = await Effect.runPromise(compressBytes(samplePayload, alg));

			const rerunEffect = decompressBytes(compressedSample, alg, { maxDecodedBytes: 64 * 1024 });
			const firstRun = await Effect.runPromise(rerunEffect);
			const secondRun = await Effect.runPromise(rerunEffect);
			expect(firstRun).toEqual(samplePayload);
			expect(secondRun).toEqual(samplePayload);

			const truncated = compressedSample.subarray(0, Math.max(1, compressedSample.byteLength - 4));
			const truncExit = await Effect.runPromiseExit(
				decompressBytes(truncated, alg, { maxDecodedBytes: 64 * 1024 }),
			);
			expect(Exit.isFailure(truncExit)).toBe(true);
			if (Exit.isFailure(truncExit)) {
				const err = Cause.findErrorOption(truncExit.cause);
				expect(Option.isSome(err) && err.value instanceof CompressionError).toBe(true);
			}

			for (const trailer of [0x00, 0x42]) {
				const withTrailing = new Uint8Array(compressedSample.byteLength + 1);
				withTrailing.set(compressedSample, 0);
				withTrailing[compressedSample.byteLength] = trailer;
				const trailExit = await Effect.runPromiseExit(
					decompressBytes(withTrailing, alg, { maxDecodedBytes: 64 * 1024 }),
				);
				expect(Exit.isFailure(trailExit)).toBe(true);
				if (Exit.isFailure(trailExit)) {
					const err = Cause.findErrorOption(trailExit.cause);
					expect(Option.isSome(err) && err.value instanceof CompressionError).toBe(true);
				}
			}

			const preAborted = new AbortController();
			preAborted.abort(new Error("already aborted"));
			const preAbortExit = await Effect.runPromiseExit(
				decompressBytes(compressedSample, alg, { signal: preAborted.signal }),
			);
			expect(Exit.isFailure(preAbortExit)).toBe(true);
			if (Exit.isFailure(preAbortExit)) {
				const err = Cause.findErrorOption(preAbortExit.cause);
				expect(Option.isSome(err) && err.value instanceof CompressionAbortedError).toBe(true);
			}

			const midController = new AbortController();
			const midStreamExit = await Effect.runPromiseExit(
				Stream.runForEach(
					decompressStream(bombCompressed, alg, {
						maxDecodedBytes: 12 * 1024 * 1024,
						inputChunkBytes: 64,
						signal: midController.signal,
					}),
					() =>
						Effect.sync(() => {
							midController.abort(new Error("mid-stream abort"));
						}),
				),
			);
			expect(Exit.isFailure(midStreamExit)).toBe(true);
			if (Exit.isFailure(midStreamExit)) {
				const err = Cause.findErrorOption(midStreamExit.cause);
				expect(Option.isSome(err) && err.value instanceof CompressionAbortedError).toBe(true);
			}
		}
	});
});

describe("Dynamic MCP JSON Schema Conformance", () => {
	test("separates Draft-07 vs Draft 2020-12 tuples, rejects empty tuples, validates local $ref, cycles, external $ref, depth-64 cap, ReDoS, post-coercion uniqueItems, BigInt multipleOf, and RFC 3986 uri", () => {
		const draft07Tuple = compileJsonSchema(
			{
				$schema: "http://json-schema.org/draft-07/schema#",
				type: "array",
				items: [{ type: "string" }, { type: "integer" }],
				additionalItems: { type: "boolean" },
			},
			{ dialect: "draft-07" },
		);
		expect(draft07Tuple.ok).toBe(true);
		expect(draft07Tuple.validate(["a", 1, true]).ok).toBe(true);
		expect(draft07Tuple.validate(["a", 1, "bad"]).ok).toBe(false);

		const draft2020Tuple = compileJsonSchema({
			$schema: "https://json-schema.org/draft/2020-12/schema",
			type: "array",
			prefixItems: [{ type: "string" }, { type: "integer" }],
			items: { type: "boolean" },
		});
		expect(draft2020Tuple.ok).toBe(true);
		expect(draft2020Tuple.validate(["a", 1, false]).ok).toBe(true);
		expect(draft2020Tuple.validate(["a", 1, 99]).ok).toBe(false);

		const emptyDraft07 = compileJsonSchema({ type: "array", items: [] }, { dialect: "draft-07" });
		expect(emptyDraft07.ok).toBe(false);
		const emptyDraft2020 = compileJsonSchema({
			$schema: "https://json-schema.org/draft/2020-12/schema",
			type: "array",
			prefixItems: [],
		});
		expect(emptyDraft2020.ok).toBe(false);

		const localRef = compileJsonSchema({
			$defs: {
				"a/b~c": { type: "object", properties: { id: { type: "integer" } }, required: ["id"] },
			},
			$ref: "#/$defs/a~1b~0c",
		});
		expect(localRef.ok).toBe(true);
		expect(localRef.validate({ id: 7 }).ok).toBe(true);
		expect(localRef.validate({ id: "nope" }).ok).toBe(false);

		const malformedTarget = compileJsonSchema({
			$defs: { broken: { type: "not-a-type" } },
			$ref: "#/$defs/broken",
		});
		expect(malformedTarget.ok).toBe(false);

		const missingRef = compileJsonSchema({ $ref: "#/$defs/missing" });
		expect(missingRef.ok).toBe(false);

		const cyclicRef = compileJsonSchema({
			$defs: { a: { $ref: "#/$defs/b" }, b: { $ref: "#/$defs/a" } },
			$ref: "#/$defs/a",
		});
		expect(cyclicRef.validate({}).ok).toBe(false);

		const externalRef = compileJsonSchema({ $ref: "https://example.com/schema.json" });
		expect(externalRef.ok).toBe(false);

		let deepSchema: Record<string, unknown> = { type: "string" };
		for (let i = 0; i < MAX_JSON_SCHEMA_DEPTH + 4; i++) {
			deepSchema = { type: "object", properties: { nested: deepSchema } };
		}
		const tooDeep = compileJsonSchema(deepSchema);
		expect(tooDeep.ok).toBe(false);

		for (const evil of ["^(a+)+$", "^([a-zA-Z]+)*$", "^(a|a)+$"]) {
			const compiled = compileJsonSchema({ type: "string", pattern: evil });
			expect(compiled.ok).toBe(false);
		}
		const fixedWidth = compileJsonSchema({ type: "string", pattern: "^(?:[A-Z]{2}){2}$" });
		expect(fixedWidth.ok).toBe(true);
		expect(fixedWidth.validate("ABCD").ok).toBe(true);
		expect(fixedWidth.validate("ABC").ok).toBe(false);

		const coercedUnique = compileJsonSchema(
			{ type: "array", items: { type: "integer" }, uniqueItems: true },
			{ coerce: true },
		);
		expect(coercedUnique.ok).toBe(true);
		expect(coercedUnique.validate(["1", 1]).ok).toBe(false);
		expect(coercedUnique.validate(["1", 2]).ok).toBe(true);

		const multipleOfSchema = compileJsonSchema({ type: "number", multipleOf: 0.1 });
		expect(multipleOfSchema.ok).toBe(true);
		expect(multipleOfSchema.validate(0.3).ok).toBe(true);
		expect(multipleOfSchema.validate(0.35).ok).toBe(false);

		const uriSchema = compileJsonSchema({ type: "string", format: "uri" });
		expect(uriSchema.ok).toBe(true);
		expect(uriSchema.validate("https://example.com/path?q=1#frag").ok).toBe(true);
		expect(uriSchema.validate("urn:isbn:0451450523").ok).toBe(true);
		expect(uriSchema.validate("/relative/path").ok).toBe(false);
		expect(uriSchema.validate("https://example.com/<bad>").ok).toBe(false);
	});
});

describe("Schema R24 & Wire Registries", () => {
	test("enforces args({}) strictness across decode, is, encode, and JSON Schema, stored() unknown-field retention, openEnum roundtrip, and registry completeness", () => {
		const emptyArgs = args({});
		expect(Schema.decodeUnknownSync(emptyArgs)({})).toEqual({});
		expect(() => Schema.decodeUnknownSync(emptyArgs)({ extra: 1 })).toThrow();
		expect(Schema.is(emptyArgs)({})).toBe(true);
		expect(Schema.is(emptyArgs)({ extra: 1 })).toBe(false);
		expect(Schema.encodeSync(emptyArgs)({})).toEqual({});
		expect(() => Schema.encodeSync(emptyArgs)({ extra: 1 } as never)).toThrow();
		for (const nonPlain of [new Date(0), new Map(), /abc/u, new Uint8Array([1, 2])]) {
			expect(() => Schema.decodeUnknownSync(emptyArgs)(nonPlain)).toThrow();
			expect(Schema.is(emptyArgs)(nonPlain)).toBe(false);
			expect(validateJsonSchema({ type: "object" }, nonPlain).ok).toBe(false);
		}
		const emptyJsonSchema = toToolJsonSchema(emptyArgs);
		expect(emptyJsonSchema).toEqual({
			additionalProperties: false,
			properties: {},
			type: "object",
		});

		const storedRecord = stored({ id: Schema.String });
		const decodedStored = Schema.decodeUnknownSync(storedRecord)({
			id: "rec_1",
			futureField: { nested: [1, 2, 3] },
		});
		expect(decodedStored.id).toBe("rec_1");
		expect(decodedStored.futureField).toEqual({ nested: [1, 2, 3] });
		expect(Schema.encodeSync(storedRecord)(decodedStored)).toEqual({
			id: "rec_1",
			futureField: { nested: [1, 2, 3] },
		});

		const openStr = openEnum(["alpha", "beta"] as const);
		expect(Schema.decodeUnknownSync(openStr)("future_gamma")).toBe("future_gamma");
		expect(Schema.encodeSync(openStr)("future_gamma")).toBe("future_gamma");

		const openFallback = openEnum(["alpha", "beta", "unknown"] as const, "unknown");
		const decodedFallback = Schema.decodeUnknownSync(openFallback)("future_delta");
		expect(decodedFallback).toEqual({ value: "unknown", raw: "future_delta" });
		expect(Schema.encodeSync(openFallback)(decodedFallback)).toBe("future_delta");

		expect(PROJECT_REFUSAL_CODES.length).toBe(148);
		expect(new Set(PROJECT_REFUSAL_CODES).size).toBe(148);
		expect(SSP_ERROR_CODES.length).toBe(15);
		expect(Object.keys(clientBehaviour).length).toBe(15);
		expect(protocolCodes.length).toBe(15);
		expect(allUserVisibleCodes.length).toBe(148 + 15);
	});

	test("verifies SSP/RP/BP/Hub wire contracts: Buffer-safe relayHubDataFrame, packTranscriptPage atomic tool groups & budgets, and HeldGroupSample.typed 4,096 B cap", () => {
		const original = encodeHubDataFrame(5, Uint8Array.from([10, 20, 30, 40]));
		const offsetBuf = toNodeBufferOffsetView(original, 12);
		const snapshotBefore = Uint8Array.from(offsetBuf);
		const relayed = relayHubDataFrame(offsetBuf, 99);
		expect(Uint8Array.from(offsetBuf)).toEqual(snapshotBefore);
		const decodedRelayed = decodeHubDataFrame(relayed);
		expect(decodedRelayed.rid).toBe(99);
		expect(Uint8Array.from(decodedRelayed.record)).toEqual(Uint8Array.from([10, 20, 30, 40]));

		const atomicEntries = [
			{ id: 1, model: [{ role: "user", content: "start" }] },
			{
				id: 2,
				model: [{ role: "assistant", content: [{ type: "toolCall", id: "call_1" }] }],
			},
			{ id: 3, model: [{ role: "toolResult", toolCallId: "call_1", content: "ok" }] },
			{ id: 4, model: [{ role: "assistant", content: "done" }] },
		];
		const packedBefore = packTranscriptPage(atomicEntries, {
			direction: "before",
			limit: 2,
			maxEntries: 10,
			maxBytes: 4096,
		});
		expect(packedBefore.kind).toBe("page");
		if (packedBefore.kind === "page") {
			expect(packedBefore.value.entries.map((e) => e.id)).toEqual([2, 3, 4]);
			expect(packedBefore.value.more).toBe(true);
		}

		const packedAfter = packTranscriptPage(atomicEntries, {
			direction: "after",
			limit: 2,
			maxEntries: 10,
			maxBytes: 4096,
		});
		expect(packedAfter.kind).toBe("page");
		if (packedAfter.kind === "page") {
			expect(packedAfter.value.entries.map((e) => e.id)).toEqual([1, 2, 3]);
			expect(packedAfter.value.more).toBe(true);
		}

		const tooLargeByEntries = packTranscriptPage(atomicEntries.slice(1, 3), {
			direction: "after",
			limit: 1,
			maxEntries: 1,
			maxBytes: 4096,
		});
		expect(tooLargeByEntries).toEqual({ kind: "too_large", limit: "entries" });

		const tooLargeByBytes = packTranscriptPage(atomicEntries.slice(1, 3), {
			direction: "after",
			limit: 5,
			maxEntries: 5,
			maxBytes: 60,
		});
		expect(tooLargeByBytes).toEqual({ kind: "too_large", limit: "bytes" });

		const makeEvGroupsRaw = (typedValueLen: number) =>
			JSON.stringify({
				t: "ev.groups",
				items: [
					{
						hostId: `host_${"a".repeat(26)}`,
						targetId: "account",
						fingerprint: "fp_1",
						hookId: `hk_0${"A".repeat(25)}`,
						type: "issue.opened",
						severity: 3,
						urgency: "routine",
						title: "Issue opened",
						count: 1,
						firstAt: 1000,
						lastAt: 1000,
						samples: [
							{
								eventId: `ev_0${"A".repeat(25)}`,
								targetId: "account",
								sourceId: `src_0${"A".repeat(25)}`,
								sourceKind: "webhook",
								provider: "github",
								type: "issue.opened",
								externalId: "ext_1",
								fingerprint: "fp_1",
								severity: 3,
								urgency: "routine",
								title: "Issue opened",
								typed: { detail: "x".repeat(typedValueLen) },
								occurredAt: 1000,
								receivedAt: 1000,
								provenance: "signed",
								payload: { inline: "e30" },
							},
						],
						deliveryIds: ["del_1"],
						escalatedAt: null,
					},
				],
			});

		const withinCap = decodeHubControl(makeEvGroupsRaw(4000));
		expect(withinCap.kind).toBe("forwarded");
		expect(encodeHubControl(withinCap)).toBe(makeEvGroupsRaw(4000));
		expect(() => decodeHubControl(makeEvGroupsRaw(4100))).toThrow(HubProtocolError);

		const daemonHello: SspHello = {
			t: "hello",
			protocol: 1,
			minor: 2,
			role: "daemon",
			epoch: "AAAAAAAAAAAAAAAAAAAAAQ",
			features: ["zstd", "browser-frame-bytes.v1"],
			compression: ["zstd", "deflate-raw"],
			calls: 64,
			limits: { message: 16 * 1024 * 1024, decoded: 64 * 1024 * 1024 },
			time: 100_000,
		};
		const clientHello: SspHello = {
			t: "hello",
			protocol: 1,
			minor: 2,
			role: "client",
			features: ["zstd", "browser-frame-bytes.v1"],
			compression: ["zstd", "deflate-raw"],
			calls: 32,
			limits: { message: 8 * 1024 * 1024, decoded: 32 * 1024 * 1024 },
			time: 100_500,
			auth: "secret-unix-token",
		};
		const neg = negotiateSspHello(daemonHello, clientHello, {
			kind: "unix",
			token: "secret-unix-token",
		});
		expect(neg.ok).toBe(true);
		if (neg.ok) {
			expect(neg.ack.compression).toBe("zstd");
			expect(neg.ack.calls).toBe(32);
			expect(neg.ack.browserFrameBytes).toBe(true);
		}

		const browserPacket: BrowserFramePacket = {
			header: {
				tabId: "tab_1",
				frameSeq: 4,
				width: 1280,
				height: 720,
				mime: "image/jpeg",
				capturedAtMs: 5000,
				controlState: "agent",
			},
			body: Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]),
		};
		const decodedBrowser = decodeBrowserFramePacket(
			toNodeBufferOffsetView(encodeBrowserFramePacket(browserPacket), 5),
		);
		expect(decodedBrowser.header).toEqual(browserPacket.header);
		expect(Uint8Array.from(decodedBrowser.body)).toEqual(Uint8Array.from(browserPacket.body));

		const decodedBp = Schema.decodeUnknownSync(BpCapabilityCard)({
			id: "cap_1",
			kind: "tool",
			name: "fs.read",
			summary: "Read a file",
			tags: ["fs"],
			source: { kind: "builtin", id: "hudson/registry", revision: "1" },
			origin: "hudson",
			effect: {},
			replay: "read",
			availability: "available",
			exposure: "core",
			sortKey: "001",
			futureExtra: "retained",
		});
		expect(decodedBp.futureExtra).toBe("retained");

		const decodedRp = Schema.decodeUnknownSync(RpHello)({
			secret: "sec",
			runnerInstanceId: "rnr_1",
			threadId: "thr_1",
			mode: "work",
			pid: 42,
			identity: { bootId: "b1", processStart: "123" },
			version: "1.0.0",
			rp: ["1.0"],
			writerEpoch: 1,
			placementEpoch: 1,
			wake: { active: false },
			summary: {
				writerEpoch: 1,
				placementEpoch: 1,
				activeConversationId: 1,
				lastEntryId: 0,
				title: "T",
				lifecycle: "live",
				wake: { active: false },
				shortSleep: false,
				run: null,
				waits: [],
				failure: null,
				queued: 0,
				context: { conversationId: 1, tokens: 0, soft: 1000, hard: 2000, cachedShare: 0 },
				commands: [],
				pausedFor: null,
				restore: null,
				titleSource: "none",
				pin: null,
				lastVisitedMs: null,
				lastInputMs: null,
				latestRun: null,
				attention: {
					approvals: 0,
					questions: 0,
					planReviews: 0,
					secrets: 0,
					decisions: 0,
					oldestPendingAt: null,
					nextInteractionId: null,
				},
				model: null,
				inferenceProfileId: null,
				usage: { inputTokens: 0, cachedTokens: 0, outputTokens: 0 },
			},
			unknownExtension: 123,
		});
		expect(decodedRp.unknownExtension).toBe(123);

		const hubFrame = encodeHubBinaryFrame({ kind: "OPEN", rid: 7, target: "host_abc" });
		const decodedHub = decodeHubBinaryFrame(toNodeBufferOffsetView(hubFrame, 3), "toHub");
		expect(decodedHub).toEqual({ kind: "OPEN", rid: 7, target: "host_abc" });
	});

	test("verifies Whole-Phase Ring 0 regressions: typed SSP exports, ADR-E11 browserFrameBytes, lone-surrogate key safety, entries/harness parity, BP01:255 token guard, and strict refinements/RP mutations", () => {
		const decodeTag = (schema: Schema.Top | undefined, input: unknown): "Success" | "Failure" => {
			expect(schema).toBeDefined();
			return Schema.decodeUnknownResult(schema as Schema.Codec<unknown, unknown>)(input)._tag;
		};

		const validThreadId = "thr_01ARZ3NDEKTSV4RRFFQ69G5FAV";
		const validReqId = "01900000-0000-7000-8000-000000000001";
		const validRuleId = "rs_01ARZ3NDEKTSV4RRFFQ69G5FAV";
		const validPreauthId = "pa_01ARZ3NDEKTSV4RRFFQ69G5FAV";
		const validProfileId = `prof_${"a".repeat(26)}`;

		const decodedRename: { readonly threadId: string; readonly title: string } =
			Schema.decodeUnknownSync(SspThreadRenameParams)({
				threadId: validThreadId,
				title: "Ring 0 regression check",
			});
		expect(decodedRename).toEqual({
			threadId: validThreadId,
			title: "Ring 0 regression check",
		});

		const emptyFeaturesDaemon: SspHello = {
			t: "hello",
			protocol: 1,
			minor: 2,
			role: "daemon",
			features: [],
			compression: [],
			calls: 16,
			limits: { message: 65_536, decoded: 65_536 },
			epoch: "AAAAAAAAAAAAAAAAAAAAAQ",
			time: 100_000,
		};
		const emptyFeaturesClient: SspHello = {
			t: "hello",
			protocol: 1,
			minor: 2,
			role: "client",
			features: [],
			compression: [],
			calls: 16,
			limits: { message: 65_536, decoded: 65_536 },
			time: 100_050,
		};
		const emptyNeg = negotiateSspHello(emptyFeaturesDaemon, emptyFeaturesClient, {
			kind: "hub",
		});
		expect(emptyNeg.ok).toBe(true);
		if (emptyNeg.ok) {
			expect(emptyNeg.ack.browserFrameBytes).toBe(true);
		}

		for (const loneSurrogate of ["\ud800", "\udfff"]) {
			let thrown: unknown;
			try {
				derivedKey("hudson/outbox/v1", "t", "e", loneSurrogate);
			} catch (err) {
				thrown = err;
			}
			expect(thrown).toBeInstanceOf(CryptoError);
			if (thrown instanceof CryptoError) {
				expect(thrown.code).toBe("invalid_encoding");
			}
		}
		let encodingThrown: unknown;
		try {
			decodeBase64UrlFromEncoding("invalid!base64");
		} catch (err) {
			encodingThrown = err;
		}
		expect(encodingThrown).toBeInstanceOf(CryptoError);
		const replacementKey = derivedKey("hudson/outbox/v1", "t", "e", "\ufffd");
		const emojiKey = derivedKey("hudson/outbox/v1", "t", "e", "🙂");
		expect(replacementKey).not.toBe(emojiKey);

		const invalidEntriesPayload = { entries: [{}], before: null, more: false };
		expect(Schema.decodeUnknownResult(SspThreadEntriesResult)(invalidEntriesPayload)._tag).toBe(
			"Failure",
		);
		expect(decodeTag(rpMethodTable["thread.entries"]?.result, invalidEntriesPayload)).toBe(
			"Failure",
		);

		expect(() => checkCatalogueSchema(HarnessErrorSummarySchema)).not.toThrow();
		expect(() => checkCatalogueSchema(ThreadHarnessSummarySchema)).not.toThrow();
		const wireHarness = {
			harness: "codex",
			effort: "high",
			lastError: {
				code: "auth_expired",
				recoverable: true,
				ctaKind: "reauthenticate",
				message: "expired",
				at: 1_700_000_000_000,
			},
			futureField: 7,
		};
		const decodedHarness = Schema.decodeUnknownSync(ThreadHarnessSummarySchema)(wireHarness);
		expect(decodedHarness.harness).toBe("codex");
		expect(decodedHarness.effort).toBe("high");
		expect(decodedHarness.lastError?.at).toBe(1_700_000_000_000);
		expect((decodedHarness as Record<string, unknown>).futureField).toBe(7);
		const reencodedHarness = Schema.encodeSync(ThreadHarnessSummarySchema)(
			decodedHarness,
		) as Record<string, unknown>;
		expect(reencodedHarness.futureField).toBe(7);
		expect(reencodedHarness.harness).toBe("codex");

		const rawJwt = "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature";
		const dirtyOwnedFrame = {
			t: "pair.open",
			pairing: rawJwt,
			kind: "device",
			expiresAt: 1_700_000_000_000,
			commit: "A".repeat(43),
		};
		const cleanOwnedFrame = {
			t: "pair.open" as const,
			pairing: "pair_clean_1",
			kind: "device" as const,
			expiresAt: 1_700_000_000_000,
			commit: "A".repeat(43),
		};
		const dirtyForwardedFrame = {
			t: "ch.answer" as const,
			interactionId: rawJwt,
			threadId: validThreadId,
			answerId: "ans_1",
			actor: "owner",
			via: "web",
		};
		const cleanForwardedFrame = {
			t: "ch.answer" as const,
			interactionId: "int_clean_1",
			threadId: validThreadId,
			answerId: "ans_1",
			actor: "owner",
			via: "web",
		};

		expect(Schema.decodeUnknownResult(HubControlFrame)(dirtyOwnedFrame)._tag).toBe("Failure");
		expect(Schema.decodeUnknownResult(HubControlFrame)(cleanOwnedFrame)._tag).toBe("Success");
		expect(Schema.decodeUnknownResult(ForwardedHubControlFrame)(dirtyForwardedFrame)._tag).toBe(
			"Failure",
		);
		expect(Schema.decodeUnknownResult(ForwardedHubControlFrame)(cleanForwardedFrame)._tag).toBe(
			"Success",
		);
		expect(() => decodeHubControl(JSON.stringify(dirtyOwnedFrame))).toThrow(HubProtocolError);
		expect(() => decodeHubControl(JSON.stringify(dirtyForwardedFrame))).toThrow(HubProtocolError);
		expect(() =>
			encodeHubControl({ kind: "owned", frame: dirtyOwnedFrame as typeof cleanOwnedFrame }),
		).toThrow();
		expect(() =>
			encodeHubControl({
				kind: "forwarded",
				t: "ch.answer",
				frame: dirtyForwardedFrame,
				raw: JSON.stringify(dirtyForwardedFrame),
			}),
		).toThrow();
		const cleanOwnedWire = encodeHubControl({ kind: "owned", frame: cleanOwnedFrame });
		expect(decodeHubControl(cleanOwnedWire).kind).toBe("owned");
		const cleanFwdWire = encodeHubControl({
			kind: "forwarded",
			t: "ch.answer",
			frame: cleanForwardedFrame,
			raw: JSON.stringify(cleanForwardedFrame),
		});
		expect(decodeHubControl(cleanFwdWire).kind).toBe("forwarded");

		expect(
			decodeTag(rpMethodTable["inference.changed"]?.params, {
				profileId: validProfileId,
				connection: rawJwt,
			}),
		).toBe("Failure");
		expect(
			decodeTag(rpMethodTable["inference.changed"]?.params, {
				profileId: validProfileId,
				connection: "ready",
			}),
		).toBe("Success");

		expect(
			Schema.decodeUnknownResult(SspBrowserInputParams)({
				tabId: "tab_1",
				event: { type: "navigate", url: "file:///etc/passwd" },
			})._tag,
		).toBe("Failure");
		expect(
			Schema.decodeUnknownResult(SspBrowserInputParams)({
				tabId: "tab_1",
				event: { type: "navigate", url: "chrome://settings" },
			})._tag,
		).toBe("Failure");
		expect(
			Schema.decodeUnknownResult(SspBrowserInputParams)({
				tabId: "../../x",
				event: { type: "takeover" },
			})._tag,
		).toBe("Failure");
		expect(
			Schema.decodeUnknownResult(SspBrowserInputParams)({
				tabId: "tab_1",
				event: { type: "navigate", url: "https://example.com" },
			})._tag,
		).toBe("Success");

		expect(
			decodeTag(sspMethodTable["commerce.handoff.get"].result, {
				continueUrl: "javascript://alert(1)",
			}),
		).toBe("Failure");
		expect(
			decodeTag(sspMethodTable["commerce.handoff.get"].result, {
				continueUrl: "https://merchant.example/checkout",
			}),
		).toBe("Success");

		expect(
			decodeTag(sspMethodTable["project.op"].result, {
				status: "applied",
			}),
		).toBe("Failure");
		expect(
			decodeTag(sspMethodTable["project.op"].result, {
				status: "applied",
				seq: 1,
				result: { ok: true },
			}),
		).toBe("Success");

		expect(
			decodeTag(rpMethodTable["blob.adopt"]?.params, {
				uploadPath: "/tmp/upload.bin",
				sha256: "a".repeat(64),
				bytes: 12,
				mediaType: "application/octet-stream",
			}),
		).toBe("Failure");
		expect(
			decodeTag(rpMethodTable["blob.adopt"]?.params, {
				uploadPath: "/tmp/upload.bin",
				sha256: "a".repeat(64),
				bytes: 12,
				mediaType: "application/octet-stream",
				requestId: validReqId,
			}),
		).toBe("Success");

		expect(decodeTag(rpMethodTable["blob.read"]?.params, { hash: "a".repeat(64), offset: 0 })).toBe(
			"Success",
		);
		expect(decodeTag(rpMethodTable["blob.read"]?.params, { cmdId: "cmd_1", length: 4096 })).toBe(
			"Success",
		);
		expect(decodeTag(rpMethodTable["blob.read"]?.params, { hash: "../../etc/passwd" })).toBe(
			"Failure",
		);
		expect(
			decodeTag(rpMethodTable["blob.read"]?.result, {
				sha256: "a".repeat(64),
				size: 12,
				bytes: 4,
				mediaType: "text/plain",
				dataBase64Url: "aGVsbA",
			}),
		).toBe("Success");
		expect(
			decodeTag(rpMethodTable["thread.fork"]?.params, {
				atEntryId: 3,
				targetThreadId: "thr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
				targetDirectory: "/home/threads/thr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
				workspace: "worktree",
				requestId: validReqId,
			}),
		).toBe("Success");
		expect(
			decodeTag(rpMethodTable["thread.fork"]?.params, {
				atEntryId: 3,
				targetThreadId: "thr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
				targetDirectory: "/home/threads/x",
				workspace: "copy",
			}),
		).toBe("Failure");
		expect(
			decodeTag(rpMethodTable["thread.fork"]?.result, {
				task: validReqId,
				thread: "thr_01ARZ3NDEKTSV4RRFFQ69G5FAV",
				conversationId: 2,
			}),
		).toBe("Success");
		expect(rpMethodTable["thread.fork"]?.allowedModes).toEqual(["work"]);
		expect(rpMethodTable["blob.read"]?.allowedModes).toEqual(["work", "view"]);

		expect(
			decodeTag(rpMethodTable["policy.rules.set"]?.params, {
				threadId: validThreadId,
			}),
		).toBe("Failure");
		expect(
			decodeTag(rpMethodTable["policy.rules.set"]?.params, {
				threadId: validThreadId,
				removeId: validRuleId,
				requestId: validReqId,
				extraUnknownKey: true,
			}),
		).toBe("Failure");

		expect(
			decodeTag(rpMethodTable["policy.preauth.set"]?.params, {
				threadId: validThreadId,
			}),
		).toBe("Failure");
		expect(
			decodeTag(rpMethodTable["policy.preauth.set"]?.params, {
				threadId: validThreadId,
				conversationId: 1,
				taskId: 1,
				runStart: 1,
				effectKey: "eff_1",
				sourceEntry: 1,
				requestId: validReqId,
				extraUnknownKey: true,
			}),
		).toBe("Failure");
		expect(
			decodeTag(rpMethodTable["policy.preauth.set"]?.params, {
				threadId: validThreadId,
				removeId: validPreauthId,
				requestId: validReqId,
				extraUnknownKey: true,
			}),
		).toBe("Failure");

		const traceparent = `00-${"4b".repeat(16)}-${"7c".repeat(8)}-01`;
		expect(decodeTag(rpMethodTable["telemetry.export.settings"]?.params, {})).toBe("Success");
		expect(decodeTag(rpMethodTable["telemetry.export.settings"]?.params, { capture: "ALL" })).toBe(
			"Failure",
		);
		expect(
			decodeTag(rpMethodTable["telemetry.export.settings"]?.result, { capture: "EVENT_ONLY" }),
		).toBe("Success");
		expect(
			decodeTag(rpMethodTable["telemetry.export.settings"]?.result, { capture: "EVERYTHING" }),
		).toBe("Failure");
		expect(
			decodeTag(rpMethodTable["telemetry.export.content"]?.params, {
				kind: "tool_result",
				traceparent,
			}),
		).toBe("Success");
		expect(
			decodeTag(rpMethodTable["telemetry.export.content"]?.params, {
				kind: "tool_result",
				traceparent: `00-${"0".repeat(32)}-${"7c".repeat(8)}-01`,
			}),
		).toBe("Failure");
		expect(
			decodeTag(rpMethodTable["telemetry.export.content"]?.params, { kind: "prompt", traceparent }),
		).toBe("Failure");
		expect(decodeTag(rpMethodTable["diagnostics.ring"]?.params, {})).toBe("Success");
		expect(decodeTag(rpMethodTable["diagnostics.ring"]?.result, { available: false })).toBe(
			"Success",
		);
		expect(decodeTag(rpMethodTable["diagnostics.thread"]?.params, { kind: "meta" })).toBe(
			"Success",
		);
		expect(
			decodeTag(rpMethodTable["diagnostics.thread"]?.params, {
				kind: "page",
				title: "Release notes",
				after: 0,
				through: 40,
			}),
		).toBe("Success");
		expect(decodeTag(rpMethodTable["diagnostics.thread"]?.params, { kind: "page", after: 0 })).toBe(
			"Failure",
		);
		expect(decodeTag(rpMethodTable["diagnostics.thread"]?.result, { kind: "dump" })).toBe(
			"Failure",
		);
		for (const method of ["diagnostics.ring", "diagnostics.thread"])
			expect(rpMethodTable[method]?.direction).toBe("daemon_to_runner");
		for (const method of ["telemetry.export.settings", "telemetry.export.content"])
			expect(rpMethodTable[method]?.direction).toBe("runner_to_daemon");

		const daemonNotifications = new Set([
			"usage.ack",
			"inference.changed",
			"policy.snapshot.changed",
		]);
		const allNotifications = [
			"inference.changed",
			"policy.snapshot.changed",
			"policy.record",
			"runner.wake",
			"runner.update",
			"runner.heartbeat",
			"runner.summary",
			"submission.settled",
			"command.started",
			"usage.ack",
			"usage.report",
		];
		for (const name of ["runner.superseded", "broker.ticket"])
			expect(rpMethodTable[name]).toBeUndefined();
		for (const name of allNotifications) {
			const desc = rpMethodTable[name];
			expect(desc?.kind).toBe("notification");
			expect(desc?.result).toBeUndefined();
			expect(desc?.direction).toBe(
				daemonNotifications.has(name) ? "daemon_to_runner" : "runner_to_daemon",
			);
		}

		expect(
			decodeTag(sspMethodTable["thread.configure"].params, {
				threadId: validThreadId,
				harness: "native",
			}),
		).toBe("Success");
		expect(
			decodeTag(sspMethodTable["thread.configure"].params, {
				threadId: validThreadId,
				harness: "pi",
			}),
		).toBe("Failure");
		expect(
			decodeTag(sspMethodTable["harness.thread.create"].params, {
				title: "External",
				harness: "codex",
				harnessProfileId: "work",
			}),
		).toBe("Success");
		expect(decodeTag(sspMethodTable["harness.thread.create"].params, { title: "No harness" })).toBe(
			"Failure",
		);
		expect(
			decodeTag(sspMethodTable["harness.thread.create"].params, {
				title: "Retired harness",
				harness: "pi",
			}),
		).toBe("Failure");
		for (const accepted of [
			{},
			{ threadId: validThreadId, title: "Rivers", inferenceProfileId: `prof_${"a".repeat(26)}` },
			{ threadId: "th_valid_legacy_1", title: "" },
			{ threadId: validReqId, kind: "chief", accountId: "acct_main" },
			{
				threadId: validThreadId,
				kind: "project",
				role: "project-manager",
				projectId: "proj_int_1",
				staffId: "st_seat",
				modelId: "gpt-5.2-codex",
				directoryPath: "/srv/threads/custom",
			},
			{ placement: { host: "build-box" } },
			{
				placement: {
					sandbox: { mode: "tools", provider: "docker", image: { kind: "oci", ref: "alpine" } },
				},
			},
		]) {
			expect(decodeTag(sspMethodTable["thread.create"].params, accepted)).toBe("Success");
		}
		for (const refused of [
			{ threadId: 123 },
			{ threadId: "thr_bad.name" },
			{ threadId: "not_prefixed" },
			{ kind: "thread" },
			{ title: "Agent", agent: { modelClass: "standard" } },
			{ workspace: { isolation: "shared" }, workKind: "general" },
			{ placement: { host: "box", region: "eu" } },
			{ inferenceProfileId: "default" },
		]) {
			expect(decodeTag(sspMethodTable["thread.create"].params, refused)).toBe("Failure");
		}
		const hostThreadRow = {
			thread_id: validThreadId,
			account_id: null,
			project_id: null,
			staff_id: null,
			kind: "direct",
			lifecycle: "live",
			title: "Rivers",
			title_source: "user",
			role: "assistant",
			harness: "native",
			model_id: null,
			directory_path: "/srv/threads/rivers",
			placement_state: "here",
			placement_epoch: 1,
			writer_epoch: 0,
			host_id: `host_${"b".repeat(26)}`,
			moved_to_host_id: null,
			active_conversation_id: 1,
			last_entry_id: 0,
			pinned: 0,
			pin_order_key: null,
			summary_rev: 1,
			published_rev: 0,
			interactive_score: 0,
			crash_count: 0,
			crash_window_start_ms: null,
			retry_after_ms: null,
			summary_json: "{}",
			created_ms: 1,
			updated_ms: 1,
		};
		const created = {
			threadId: validThreadId,
			hostId: hostThreadRow.host_id,
			placementEpoch: 1,
			thread: hostThreadRow,
		};
		expect(decodeTag(sspMethodTable["thread.create"].result, created)).toBe("Success");
		expect(decodeTag(sspMethodTable["harness.thread.create"].result, created)).toBe("Success");
		expect(decodeTag(sspMethodTable["thread.create"].result, { thread: validThreadId })).toBe(
			"Failure",
		);
		const { directory_path: _redacted, ...memberRow } = hostThreadRow;
		const placementRow = {
			thread_id: validThreadId,
			account_id: null,
			host_id: hostThreadRow.host_id,
			placement_epoch: 1,
			writer_epoch: 0,
			state: "settled",
			migration_id: null,
			peer_host_id: null,
			snapshot_digest: null,
			deadline_ms: null,
			arbiter_json: "{}",
			updated_ms: 1,
		};
		for (const thread of [hostThreadRow, memberRow]) {
			expect(
				decodeTag(sspMethodTable["thread.get"].result, {
					thread,
					placement: placementRow,
					activeRunner: null,
					pendingCount: 0,
					recovery: null,
				}),
			).toBe("Success");
		}
		expect(
			decodeTag(sspMethodTable["thread.get"].result, {
				thread: { ...hostThreadRow, placement_epoch: 0 },
				placement: null,
				activeRunner: null,
				pendingCount: 0,
				recovery: null,
			}),
		).toBe("Failure");
		expect(decodeTag(sspMethodTable["thread.get"].params, { threadId: 42 })).toBe("Failure");
		expect(
			decodeTag(sspMethodTable["thread.rename"].result, { threadId: validThreadId, title: "B" }),
		).toBe("Success");
		expect(decodeTag(sspMethodTable["thread.rename"].result, { task: "t" })).toBe("Failure");
		expect(
			decodeTag(sspMethodTable["thread.archive"].result, {
				threadId: validThreadId,
				lifecycle: "archived",
			}),
		).toBe("Success");
		expect(
			decodeTag(sspMethodTable["thread.unarchive"].result, {
				threadId: validThreadId,
				lifecycle: "archived",
			}),
		).toBe("Failure");
		expect(decodeTag(sspMethodTable["host.halt"].params, {})).toBe("Success");
		expect(decodeTag(sspMethodTable["host.halt"].params, { reason: "" })).toBe("Failure");
		expect(
			decodeTag(sspMethodTable["host.halt"].result, { halted: true, reason: "owner_halt" }),
		).toBe("Success");
		expect(sspMethodTable["host.halt"].mutation).toBe(true);
		expect(sspMethodTable["host.identity"].mutation).toBe(false);
		expect(sspMethodTable["host.status"].mutation).toBe(false);
		expect(decodeTag(sspMethodTable["host.status"].params, { verbose: true })).toBe("Failure");

		const leaseId = "cl_01ARZ3NDEKTSV4RRFFQ69G5FAV";
		const otherLeaseId = "cl_01ARZ3NDEKTSV4RRFFQ69G5FAW";
		const profileId = `prof_${"a".repeat(26)}`;
		expect(
			decodeTag(sspMethodTable["credential.lease.acquire"].params, {
				lease: leaseId,
				profileId,
				reason: "unauthorized",
				threads: [validThreadId],
			}),
		).toBe("Failure");
		expect(
			decodeTag(sspMethodTable["credential.lease.acquire"].result, {
				type: "grant",
				lease: leaseId,
				generation: 2,
				enc: "A".repeat(87),
				sealed: "B".repeat(32),
				aad: {
					lessee: `p_${"a".repeat(20)}`,
					lease: otherLeaseId,
					profileId,
					generation: 2,
					expiresInS: 600,
				},
			}),
		).toBe("Failure");
		expect(
			decodeTag(sspMethodTable["host.settings.set"].params, {
				values: {
					"commerce.signatureTags": {
						"http://insecure.example": "tag_1",
					},
				},
			}),
		).toBe("Failure");
	});

	test("verifies the membership log, thread key, RTC signalling and capability coverage SSP contracts against real signed entries", () => {
		const decodeTag = (schema: Schema.Top, input: unknown) =>
			Schema.decodeUnknownResult(schema as Schema.Codec<unknown, unknown>)(input)._tag;
		const owner = p256Keygen();
		const genesis = createGenesisEntry(
			{
				origin: "https://control.example",
				rpId: "control.example",
				device: {
					principalId: "p_ownerphone0000000000",
					kind: "device",
					role: "admin",
					name: "Owner Phone",
					sig: owner.jwk,
					kx: p256Keygen().jwk,
					nx: base64UrlEncode(x25519Keygen().publicKey),
					capabilities: [],
					notAfter: null,
					via: "genesis",
				},
			} as Parameters<typeof createGenesisEntry>[0],
			owner.privateKey,
			1_790_000_000,
		);
		const tablet = signMembershipEntry(
			createNextMembershipEntry(genesis, {
				op: "add_principal",
				ts: 1_790_000_060,
				signer: { type: "device", kid: jwkThumbprint(owner.jwk) },
				body: {
					principalId: "p_kitchentablet0000000",
					kind: "device",
					role: "member",
					name: "Kitchen Tablet",
					sig: p256Keygen().jwk,
					kx: p256Keygen().jwk,
					nx: base64UrlEncode(x25519Keygen().publicKey),
					capabilities: [],
					notAfter: null,
					via: "pairing",
				},
			}),
			owner.privateKey,
		);
		const head = { seq: 1, hash: membershipEntryHash(tablet) };
		const entries = sspMethodTable["log.entries"];
		expect(decodeTag(entries.params, { after: -1 })).toBe("Success");
		expect(decodeTag(entries.params, { after: -2 })).toBe("Failure");
		expect(decodeTag(entries.params, { after: 0.5 })).toBe("Failure");
		expect(decodeTag(entries.result, { head, entries: [genesis, tablet] })).toBe("Success");
		expect(decodeTag(entries.result, { head, entries: [] })).toBe("Success");
		expect(decodeTag(entries.result, { head: { seq: 1, hash: "short" }, entries: [tablet] })).toBe(
			"Failure",
		);
		expect(
			decodeTag(entries.result, { head, entries: [{ ...genesis, op: "account.create" }] }),
		).toBe("Failure");
		expect(decodeTag(entries.result, { head, entries: [{ ...tablet, sig: undefined }] })).toBe(
			"Failure",
		);
		expect(decodeTag(sspMethodTable["log.push"].params, { entries: [tablet] })).toBe("Success");
		expect(decodeTag(sspMethodTable["log.push"].params, { entries: [] })).toBe("Failure");
		const keys = sspMethodTable["keys.threads"];
		expect(
			decodeTag(keys.params, {
				threads: [{ threadId: "thr_01ARZ3NDEKTSV4RRFFQ69G5FAV", tkid: 0 }],
			}),
		).toBe("Success");
		expect(decodeTag(keys.params, { threads: [{ threadId: "thread-1" }] })).toBe("Failure");
		for (const method of ["rtc.offer", "rtc.candidate", "rtc.cancel"] as const)
			expect(sspMethodTable[method].feature).toBe("rtc");
		expect(decodeTag(sspMethodTable["rtc.offer"].params, { attempt: "a1", sdp: "v=0" })).toBe(
			"Success",
		);
		expect(
			decodeTag(sspMethodTable["rtc.candidate"].params, {
				attempt: "a1",
				candidate: null,
				mid: null,
			}),
		).toBe("Success");
		expect(decodeTag(sspMethodTable["rtc.cancel"].params, { attempt: "" })).toBe("Failure");
		const coverage = sspMethodTable["account.coverage.observe"];
		const observation = {
			account: `acct_${"c".repeat(26)}`,
			host: `host_${"h".repeat(26)}`,
			kind: "mcp.silent",
			name: "calendar-mcp",
			available: false,
			observedAt: 1_790_000_000_000,
		};
		expect(coverage.mutation).toBe(true);
		expect(decodeTag(coverage.params, observation)).toBe("Success");
		expect(decodeTag(coverage.params, { ...observation, kind: "connector.refresh_failed" })).toBe(
			"Success",
		);
		expect(decodeTag(coverage.params, { ...observation, kind: "host.disconnected" })).toBe(
			"Failure",
		);
		expect(decodeTag(coverage.params, { ...observation, name: "" })).toBe("Failure");
		expect(decodeTag(coverage.params, { ...observation, observedAt: -1 })).toBe("Failure");
		expect(decodeTag(coverage.result, { accepted: true })).toBe("Success");
		expect(decodeTag(coverage.result, { accepted: false })).toBe("Failure");
	});
});

describe("Protected Crypto & State-Machine Properties", () => {
	test("Noise_IK_25519_AESGCM_SHA256 roundtrip, concurrent direction serialization, 24h monotonic expiry (TestClock), and mid-flight interrupt retirement", async () => {
		const initiatorKey = x25519Keygen();
		const responderKey = x25519Keygen();
		const prologue = buildNoisePrologue("acct_1", "dev_1", "host_1");

		const program = Effect.gen(function* () {
			const initPending = yield* createNoiseInitiator({
				staticKey: initiatorKey,
				responderStaticPublicKey: responderKey.publicKey,
				prologue,
				payload: new TextEncoder().encode("hello-1"),
			});
			const respPending = yield* acceptNoiseResponder({
				staticKey: responderKey,
				message1: initPending.message1,
				prologue,
			});
			expect(new TextDecoder().decode(respPending.payload)).toBe("hello-1");
			expect(respPending.remoteStaticPublicKey).toEqual(initiatorKey.publicKey);

			const respDone = yield* respPending.respond(new TextEncoder().encode("hello-2"));
			const initDone = yield* initPending.finish(respDone.message2);
			expect(new TextDecoder().decode(initDone.payload)).toBe("hello-2");
			expect(initDone.session.handshakeHash).toEqual(respDone.session.handshakeHash);

			const messages = Array.from({ length: 16 }, (_, i) => new TextEncoder().encode(`msg-${i}`));
			const sealed = yield* Effect.all(
				messages.map((m) => initDone.session.seal(m)),
				{ concurrency: "unbounded" },
			);
			const opened = yield* Effect.all(
				sealed.map((ct) => respDone.session.open(ct)),
				{ concurrency: "unbounded" },
			);
			expect(opened.map((b) => new TextDecoder().decode(b))).toEqual(
				messages.map((m) => new TextDecoder().decode(m)),
			);

			yield* initDone.session.rekeySend();
			yield* respDone.session.rekeyReceive();
			const postRekeyCt = yield* initDone.session.seal(new TextEncoder().encode("after-rekey"));
			const postRekeyPt = yield* respDone.session.open(postRekeyCt);
			expect(new TextDecoder().decode(postRekeyPt)).toBe("after-rekey");

			yield* TestClock.adjust(Duration.hours(24));
			const expiredExit = yield* Effect.exit(
				initDone.session.seal(new TextEncoder().encode("late")),
			);
			expect(Exit.isFailure(expiredExit)).toBe(true);
			if (Exit.isFailure(expiredExit)) {
				const err = Cause.findErrorOption(expiredExit.cause);
				expect(Option.isSome(err)).toBe(true);
				if (Option.isSome(err)) {
					expect(err.value).toBeInstanceOf(NoiseError);
					expect((err.value as NoiseError).code).toBe("session_expired");
				}
			}
			expect(initDone.session.retired).toBe(true);
			respDone.session.destroy();

			const exchangeStarted = yield* Deferred.make<void>();
			const initScope = yield* Scope.make();
			const interruptedInitFiber = yield* Effect.forkChild(
				openScopedNoiseInitiator({
					staticKey: initiatorKey,
					responderStaticPublicKey: responderKey.publicKey,
					prologue,
					exchange: () =>
						Effect.gen(function* () {
							yield* Deferred.succeed(exchangeStarted, undefined);
							return yield* Effect.never;
						}),
				}).pipe(Scope.provide(initScope)),
			);
			yield* Deferred.await(exchangeStarted);
			yield* Fiber.interrupt(interruptedInitFiber);
			const interruptedInitExit = yield* Fiber.await(interruptedInitFiber);
			expect(Exit.isFailure(interruptedInitExit)).toBe(true);
			yield* Scope.close(initScope, Exit.void);

			const authStarted = yield* Deferred.make<void>();
			const respPendingSource = yield* createNoiseInitiator({
				staticKey: initiatorKey,
				responderStaticPublicKey: responderKey.publicKey,
				prologue,
			});
			const respScope = yield* Scope.make();
			const interruptedRespFiber = yield* Effect.forkChild(
				openScopedNoiseResponder({
					staticKey: responderKey,
					message1: respPendingSource.message1,
					prologue,
					authorize: () =>
						Effect.gen(function* () {
							yield* Deferred.succeed(authStarted, undefined);
							return yield* Effect.never;
						}),
				}).pipe(Scope.provide(respScope)),
			);
			yield* Deferred.await(authStarted);
			yield* Fiber.interrupt(interruptedRespFiber);
			const interruptedRespExit = yield* Fiber.await(interruptedRespFiber);
			expect(Exit.isFailure(interruptedRespExit)).toBe(true);
			yield* Scope.close(respScope, Exit.void);
			respPendingSource.discard();

			const liveScope = yield* Scope.make();
			let scopedResponderSession: { readonly session: (typeof initDone)["session"] } | undefined;
			const scopedInit = yield* openScopedNoiseInitiator({
				staticKey: initiatorKey,
				responderStaticPublicKey: responderKey.publicKey,
				prologue,
				exchange: (message1) =>
					Effect.gen(function* () {
						const accepted = yield* openScopedNoiseResponder({
							staticKey: responderKey,
							message1,
							prologue,
							authorize: () => Effect.succeed(new Uint8Array(0)),
						}).pipe(Scope.provide(liveScope));
						scopedResponderSession = { session: accepted.session };
						return accepted.message2;
					}),
			}).pipe(Scope.provide(liveScope));
			expect(scopedResponderSession).toBeDefined();
			const responderSession = scopedResponderSession?.session;
			if (!responderSession) {
				throw new Error("expected scoped responder session");
			}

			const batchPayloads = Array.from({ length: 16 }, (_, idx) =>
				new TextEncoder().encode(`cancel-batch-${idx}`),
			);
			const sealFibers = yield* Effect.forEach(batchPayloads, (payload) =>
				Effect.forkChild(scopedInit.session.seal(payload)),
			);
			for (let idx = 4; idx < 12; idx++) {
				const target = sealFibers[idx];
				if (target) yield* Fiber.interrupt(target);
			}
			const exits = yield* Effect.forEach(sealFibers, (f) => Fiber.await(f));

			if (scopedInit.session.retired) {
				const afterRetireExit = yield* Effect.exit(
					scopedInit.session.seal(new TextEncoder().encode("after-retire")),
				);
				expect(Exit.isFailure(afterRetireExit)).toBe(true);
				if (Exit.isFailure(afterRetireExit)) {
					const err = Cause.findErrorOption(afterRetireExit.cause);
					expect(
						Option.isSome(err) &&
							err.value instanceof NoiseError &&
							err.value.code === "cipher_retired",
					).toBe(true);
				}
			} else {
				const sealedFrames: { readonly idx: number; readonly ct: Uint8Array }[] = [];
				for (let idx = 0; idx < exits.length; idx++) {
					const exit = exits[idx];
					if (exit && Exit.isSuccess(exit)) {
						sealedFrames.push({ idx, ct: exit.value });
					}
				}
				for (const item of sealedFrames) {
					const openedPt = yield* responderSession.open(item.ct);
					expect(new TextDecoder().decode(openedPt)).toBe(`cancel-batch-${item.idx}`);
				}
				const followUpCt = yield* scopedInit.session.seal(new TextEncoder().encode("post-batch"));
				const followUpPt = yield* responderSession.open(followUpCt);
				expect(new TextDecoder().decode(followUpPt)).toBe("post-batch");
			}

			yield* Scope.close(liveScope, Exit.void);
			expect(scopedInit.session.retired).toBe(true);
			expect(responderSession.retired).toBe(true);
			const afterScopeExit = yield* Effect.exit(
				scopedInit.session.seal(new TextEncoder().encode("after-scope-close")),
			);
			expect(Exit.isFailure(afterScopeExit)).toBe(true);
			if (Exit.isFailure(afterScopeExit)) {
				const err = Cause.findErrorOption(afterScopeExit.cause);
				expect(
					Option.isSome(err) &&
						err.value instanceof NoiseError &&
						err.value.code === "cipher_retired",
				).toBe(true);
			}
		});

		await Effect.runPromise(Effect.provide(program, TestClock.layer()));
	});

	test("HPKE DHKEM(P-256)/AES-256-GCM 65-byte enc + chunked stream tamper, reorder, and truncation rejection", async () => {
		const pair = await Effect.runPromise(generateHpkeKeyPair("p256"));
		const plaintext = new TextEncoder().encode("sealed-mailbox-command");
		const aad = new TextEncoder().encode("acct_1|host_1|req_1");

		const box = await Effect.runPromise(
			hpkeSeal({
				recipientPublicKey: pair.rawPublicKey,
				info: "hudson/mail/v1",
				aad,
				plaintext,
				kem: "p256",
				aead: "aes-256-gcm",
			}),
		);
		expect(box.enc.byteLength).toBe(HPKE_P256_ENC_BYTES);
		expect(box.enc[0]).toBe(0x04);

		const opened = await Effect.runPromise(
			hpkeOpen({
				recipientKey: pair.privateKey,
				info: "hudson/mail/v1",
				aad,
				box,
				kem: "p256",
				aead: "aes-256-gcm",
			}),
		);
		expect(opened).toEqual(plaintext);

		const key = randomBytes(32);
		const streamInput = randomBytes(200);
		const chunks: Uint8Array[] = [];
		let sealedDigest: Uint8Array | undefined;
		for await (const chunk of sealChunkedStream(
			key,
			{
				chunkSize: 64,
				baseAad: aad,
				onComplete: (info) => {
					sealedDigest = info.plaintextSha256;
				},
			},
			[streamInput],
		)) {
			chunks.push(chunk);
		}
		expect(chunks.length).toBe(1 + 4);
		expect(sealedDigest).toBeDefined();

		const openedChunks: Uint8Array[] = [];
		for await (const pt of openChunkedStream(
			key,
			{
				chunkSize: 64,
				baseAad: aad,
				expectedPlaintextBytes: streamInput.byteLength,
				...(sealedDigest !== undefined ? { expectedPlaintextSha256: sealedDigest } : {}),
			},
			chunks,
		)) {
			openedChunks.push(pt);
		}
		const reconstructed = new Uint8Array(streamInput.byteLength);
		let pos = 0;
		for (const c of openedChunks) {
			reconstructed.set(c, pos);
			pos += c.byteLength;
		}
		expect(reconstructed).toEqual(streamInput);

		const tampered = chunks.map((c) => c.slice());
		const targetChunk = tampered[2];
		if (targetChunk) targetChunk[0] = (targetChunk[0] ?? 0) ^ 0xff;
		const tamperExit = await Effect.runPromiseExit(
			Stream.runDrain(openEffectStream(key, { chunkSize: 64, baseAad: aad }, tampered)),
		);
		expect(Exit.isFailure(tamperExit)).toBe(true);
		if (Exit.isFailure(tamperExit)) {
			const err = Cause.findErrorOption(tamperExit.cause);
			expect(Option.isSome(err) && err.value instanceof HpkeError).toBe(true);
		}

		const reordered = [chunks[0], chunks[2], chunks[1], chunks[3], chunks[4]].filter(
			(chunk): chunk is Uint8Array<ArrayBuffer> => chunk !== undefined,
		);
		expect(reordered.length).toBe(5);
		const reorderExit = await Effect.runPromiseExit(
			Stream.runDrain(openEffectStream(key, { chunkSize: 64, baseAad: aad }, reordered)),
		);
		expect(Exit.isFailure(reorderExit)).toBe(true);

		const truncated = chunks.slice(0, chunks.length - 1);
		const truncExit = await Effect.runPromiseExit(
			Stream.runDrain(openEffectStream(key, { chunkSize: 64, baseAad: aad }, truncated)),
		);
		expect(Exit.isFailure(truncExit)).toBe(true);

		const effectRoundtrip = await Effect.runPromise(
			Stream.runCollect(
				openEffectStream(
					key,
					{ chunkSize: 64, baseAad: aad },
					await Effect.runPromise(
						Stream.runCollect(
							sealEffectStream(key, { chunkSize: 64, baseAad: aad }, [streamInput]),
						),
					),
				),
			),
		);
		expect(effectRoundtrip.length).toBeGreaterThan(0);
	});

	test("DPoP atomic nonce/replay, +-300s clock skew bounds (TestClock), and RFC 7518 ES256 high-S acceptance", async () => {
		const kp = p256Keygen();
		const thumb = jwkThumbprint(kp.jwk);

		const program = Effect.gen(function* () {
			yield* TestClock.setTime(1_700_000_000_000);
			const store = yield* makeInMemoryDpopReplayStore(300);
			const request = { method: "POST", url: "https://hub.example.com/v1/token" };
			const nonce = yield* store.issueNonce({
				thumbprint: thumb,
				method: request.method,
				uri: request.url,
			});

			const proof = yield* createDpopProof(
				{ request, publicKey: kp.jwk, nonce, jti: "jti_unique_1" },
				kp.privateKey,
			);
			const verified = yield* verifyDpopProof({
				proof,
				request,
				requireNonce: true,
				replayStore: store,
			});
			expect(verified.thumbprint).toBe(thumb);
			expect(verified.nonce).toBe(nonce);

			const replayExit = yield* Effect.exit(
				verifyDpopProof({ proof, request, requireNonce: true, replayStore: store }),
			);
			expect(Exit.isFailure(replayExit)).toBe(true);
			if (Exit.isFailure(replayExit)) {
				const err = Cause.findErrorOption(replayExit.cause);
				expect(Option.isSome(err) && (err.value as DpopError).code === "dpop_replay").toBe(true);
			}

			const reusedNonceProof = yield* createDpopProof(
				{ request, publicKey: kp.jwk, nonce, jti: "jti_unique_2" },
				kp.privateKey,
			);
			const consumedNonceExit = yield* Effect.exit(
				verifyDpopProof({
					proof: reusedNonceProof,
					request,
					requireNonce: true,
					replayStore: store,
				}),
			);
			expect(Exit.isFailure(consumedNonceExit)).toBe(true);
			if (Exit.isFailure(consumedNonceExit)) {
				const err = Cause.findErrorOption(consumedNonceExit.cause);
				expect(Option.isSome(err) && (err.value as DpopError).code === "use_dpop_nonce").toBe(true);
			}

			const skewProof = yield* createDpopProof(
				{ request, publicKey: kp.jwk, jti: "jti_skew" },
				kp.privateKey,
			);
			yield* TestClock.adjust(Duration.seconds(300));
			const atBoundary = yield* verifyDpopProof({ proof: skewProof, request });
			expect(atBoundary.jti).toBe("jti_skew");

			yield* TestClock.adjust(Duration.seconds(1));
			const pastBoundaryExit = yield* Effect.exit(verifyDpopProof({ proof: skewProof, request }));
			expect(Exit.isFailure(pastBoundaryExit)).toBe(true);
			if (Exit.isFailure(pastBoundaryExit)) {
				const err = Cause.findErrorOption(pastBoundaryExit.cause);
				expect(Option.isSome(err) && (err.value as DpopError).code === "clock_skew").toBe(true);
			}

			const highSProof = yield* createDpopProof(
				{ request, publicKey: kp.jwk, jti: "jti_high_s" },
				{
					sign: (bytes) =>
						Effect.sync(() => {
							const lowS = p256Sign(kp.privateKey, bytes, "raw");
							const highS = flipToHighS(lowS);
							expect(isCanonicalLowS(highS)).toBe(false);
							return highS;
						}),
				},
			);
			const verifiedHighS = yield* verifyDpopProof({ proof: highSProof, request });
			expect(verifiedHighS.jti).toBe("jti_high_s");
		});

		await Effect.runPromise(Effect.provide(program, TestClock.layer()));
	});

	test("Membership WebAuthn passkey, recovery allowlist, low-S hash uniqueness, and checkpoint-loss firstSeen rebuild", async () => {
		const adminSig = p256Keygen();
		const adminNx = x25519Keygen();
		const recoverySig = p256Keygen();
		const recoveryKx = p256Keygen();
		const passkeyKp = p256Keygen();
		const newAdminSig = p256Keygen();
		const newAdminNx = x25519Keygen();
		const origin = "https://app.hudson.test";
		const rpId = "hudson.test";
		const t0 = 1_700_000_000;

		const genesis = createGenesisEntry(
			{
				device: {
					principalId: "dev_admin_1",
					kind: "device",
					role: "admin",
					name: "Admin Laptop",
					sig: adminSig.jwk,
					nx: base64UrlEncode(adminNx.publicKey),
					capabilities: ["*"],
					notAfter: null,
					via: "genesis",
				},
				origin,
				rpId,
				recovery: { sig: recoverySig.jwk, kx: recoveryKx.jwk },
			},
			adminSig.privateKey,
			t0,
		);
		const genesisHash = membershipEntryHash(genesis);

		const highSGenesis = {
			...genesis,
			sig: base64UrlEncode(flipToHighS(base64UrlDecode(genesis.sig as string))),
		};
		expect(verifyMembershipEntrySignature(genesis, adminSig.jwk)).toBe(true);
		expect(verifyMembershipEntrySignature(highSGenesis, adminSig.jwk)).toBe(false);

		const enrollPasskeyDraft = createNextMembershipEntry(genesis, {
			op: "passkey_grant",
			ts: t0 + 10,
			body: {
				action: "enroll",
				credId: "cred_pk_1",
				publicKey: passkeyKp.jwk,
				rpId,
				transports: ["internal"],
			},
			signer: { type: "device", kid: jwkThumbprint(adminSig.jwk) },
		});
		const enrollPasskey = signMembershipEntry(enrollPasskeyDraft, adminSig.privateKey);
		const enrollHash = membershipEntryHash(enrollPasskey);

		const passkeyAddAdminDraft = createNextMembershipEntry(enrollPasskey, {
			op: "add_principal",
			ts: t0 + 20,
			body: {
				principalId: "dev_admin_2",
				kind: "device",
				role: "admin",
				name: "Backup Admin",
				sig: newAdminSig.jwk,
				nx: base64UrlEncode(newAdminNx.publicKey),
				capabilities: ["*"],
				notAfter: null,
				via: "passkey",
			},
			signer: { type: "passkey", kid: jwkThumbprint(passkeyKp.jwk) },
		});
		const assertion = createWebAuthnPasskeyAssertion(passkeyAddAdminDraft, {
			credId: "cred_pk_1",
			privateKey: passkeyKp.privateKey,
			origin,
			rpId,
		});
		const passkeyAddAdmin = attachPasskeyAssertion(passkeyAddAdminDraft, assertion);
		const passkeyAddHash = membershipEntryHash(passkeyAddAdmin);

		const pollutedAssertionEntry = {
			...passkeyAddAdmin,
			sig: { ...assertion, extraUnauthenticated: "tamper" },
		};
		expect(() => membershipEntryHash(pollutedAssertionEntry)).toThrow(MembershipError);

		const highSDerAssertion = {
			...passkeyAddAdmin,
			sig: {
				...assertion,
				response: {
					...assertion.response,
					signature: base64UrlEncode(
						signatureToDer(flipToHighS(base64UrlDecode(genesis.sig as string))),
					),
				},
			},
		};
		expect(() => membershipEntryHash(highSDerAssertion)).toThrow(MembershipError);

		const firstSeen = new Map<string, number>([
			[enrollHash, t0 + 10],
			[passkeyAddHash, t0 + 20],
		]);
		const beforeWait = verifyMembershipChain(
			genesisHash,
			[genesis, enrollPasskey, passkeyAddAdmin],
			{ now: t0 + 20 + MEMBERSHIP_WAITING_PERIOD_SECONDS - 1, firstSeen },
		);
		expect(beforeWait.principals.has("dev_admin_2")).toBe(false);
		expect(beforeWait.pending.has(2)).toBe(true);

		const afterWait = verifyMembershipChain(
			genesisHash,
			[genesis, enrollPasskey, passkeyAddAdmin],
			{ now: t0 + 20 + MEMBERSHIP_WAITING_PERIOD_SECONDS, firstSeen },
		);
		expect(afterWait.principals.has("dev_admin_2")).toBe(true);
		expect(afterWait.resolutions.get(2)).toBe("aged");

		const forbiddenRecoveryRotateDraft = createNextMembershipEntry(enrollPasskey, {
			op: "rotate_key",
			ts: t0 + 30,
			body: { principalId: "dev_admin_1", name: "Renamed" },
			signer: { type: "recovery", kid: jwkThumbprint(recoverySig.jwk) },
		});
		const forbiddenRecoveryRotate = signMembershipEntry(
			forbiddenRecoveryRotateDraft,
			recoverySig.privateKey,
		);
		expect(() =>
			verifyMembershipChain(genesisHash, [genesis, enrollPasskey, forbiddenRecoveryRotate], {
				now: t0 + 30,
			}),
		).toThrow(MembershipError);

		const allowedRecoveryAddDraft = createNextMembershipEntry(enrollPasskey, {
			op: "add_principal",
			ts: t0 + 30,
			body: {
				principalId: "dev_member_recovery",
				kind: "device",
				role: "member",
				name: "Recovered Device",
				sig: newAdminSig.jwk,
				nx: base64UrlEncode(newAdminNx.publicKey),
				capabilities: ["read"],
				notAfter: null,
				via: "recovery",
			},
			signer: { type: "recovery", kid: jwkThumbprint(recoverySig.jwk) },
		});
		const allowedRecoveryAdd = signMembershipEntry(allowedRecoveryAddDraft, recoverySig.privateKey);
		const verifiedRecovery = verifyMembershipChain(
			genesisHash,
			[genesis, enrollPasskey, allowedRecoveryAdd],
			{ now: t0 + 30 },
		);
		expect(verifiedRecovery.principals.has("dev_member_recovery")).toBe(true);

		const missingFirstSeenExit = await Effect.runPromiseExit(
			Effect.provide(
				Effect.gen(function* () {
					yield* TestClock.setTime((t0 + 100) * 1000);
					return yield* openVerifiedMembershipHistory({
						pinnedGenesis: genesisHash,
						loadCheckpoint: () => Effect.succeed(undefined),
						loadFullChain: () =>
							Effect.succeed({
								entries: [genesis, enrollPasskey, passkeyAddAdmin],
								firstSeen: new Map([[enrollHash, t0 + 10]]),
							}),
						fetchSuffix: () => Effect.succeed([]),
						commitSuffix: () => Effect.void,
						recordFork: () => Effect.void,
					});
				}),
				TestClock.layer(),
			),
		);
		expect(Exit.isFailure(missingFirstSeenExit)).toBe(true);
		if (Exit.isFailure(missingFirstSeenExit)) {
			const err = Cause.findErrorOption(missingFirstSeenExit.cause);
			expect(Option.isSome(err) && (err.value as NoiseError).code === "membership_invalid").toBe(
				true,
			);
		}

		let savedCheckpoint: unknown;
		const rebuiltHandle = await Effect.runPromise(
			Effect.provide(
				Effect.gen(function* () {
					yield* TestClock.setTime((t0 + 20 + MEMBERSHIP_WAITING_PERIOD_SECONDS - 10) * 1000);
					return yield* openVerifiedMembershipHistory({
						pinnedGenesis: genesisHash,
						loadCheckpoint: () => Effect.succeed({ corrupted: true }),
						loadFullChain: () =>
							Effect.succeed({
								entries: [genesis, enrollPasskey, passkeyAddAdmin],
								firstSeen,
							}),
						fetchSuffix: () => Effect.succeed([]),
						commitSuffix: () => Effect.void,
						saveCheckpoint: (cp) =>
							Effect.sync(() => {
								savedCheckpoint = cp;
							}),
						recordFork: () => Effect.void,
					});
				}),
				TestClock.layer(),
			),
		);
		expect(rebuiltHandle.rebuiltFromFullChain).toBe(true);
		const rebuiltState = await Effect.runPromise(rebuiltHandle.state());
		expect(rebuiltState.pending.has(2)).toBe(true);
		expect(rebuiltState.principals.has("dev_admin_2")).toBe(false);
		expect(savedCheckpoint).toEqual(serializeMembershipCheckpoint(rebuiltState));
	});

	test("Arbiter M0-M9 single-owner, CAS handover idempotency, post-release barrier, and cleanup preservation", () => {
		const accountId = "acct_1";
		const threadId = "thr_1";
		const migId = "mig_1";
		const digest = "a".repeat(64);
		const carryDigest = "b".repeat(64);
		const hostA = { kind: "host" as const, hostId: "host_A" };
		const hostB = { kind: "host" as const, hostId: "host_B" };
		const device = { kind: "device" as const, principalId: "dev_1" };

		let state: ArbiterState = {
			accountId,
			threadId,
			row: null,
			receipts: {},
		};

		const step = (op: ArbiterOp) => {
			const res = applyArbiterOp(state, op);
			expect(res._tag).toBe("Applied");
			if (res._tag === "Applied") {
				state = res.state;
			}
			return res;
		};

		step({
			_tag: "Register",
			accountId,
			threadId,
			requestId: "r0",
			caller: hostA,
			hostId: "host_A",
			nowMs: 1000,
		});
		step({
			_tag: "Preflight",
			accountId,
			threadId,
			requestId: "r1",
			caller: hostA,
			migId,
			sourceHostId: "host_A",
			destinationHostId: "host_B",
			expectedEpoch: 1,
			deadlineMs: 60_000,
			nowMs: 1100,
		});
		step({
			_tag: "Begin",
			accountId,
			threadId,
			requestId: "r2",
			caller: hostA,
			migId,
			sourceHostId: "host_A",
			destinationHostId: "host_B",
			expectedEpoch: 1,
			deadlineMs: 60_000,
			nowMs: 1200,
		});
		step({
			_tag: "QuiesceCarry",
			accountId,
			threadId,
			requestId: "r3",
			caller: hostA,
			migId,
			expectedEpoch: 1,
			watermarkSeq: 12,
			carryDigest,
			nowMs: 1300,
		});
		step({
			_tag: "Snapshot",
			accountId,
			threadId,
			requestId: "r4",
			caller: hostA,
			migId,
			expectedEpoch: 1,
			snapshotDigest: digest,
			nowMs: 1400,
		});
		step({
			_tag: "Transfer",
			accountId,
			threadId,
			requestId: "r5",
			caller: hostA,
			migId,
			expectedEpoch: 1,
			snapshotDigest: digest,
			route: "direct_daemon",
			bytesTransferred: 4096,
			nowMs: 1500,
		});
		step({
			_tag: "Verify",
			accountId,
			threadId,
			requestId: "r6",
			caller: hostB,
			migId,
			expectedEpoch: 1,
			snapshotDigest: digest,
			nowMs: 1600,
		});
		step({
			_tag: "MarkReleasing",
			accountId,
			threadId,
			requestId: "r7",
			caller: hostA,
			migId,
			expectedEpoch: 1,
			snapshotDigest: digest,
			nowMs: 1700,
		});

		const postReleaseCancel = applyArbiterOp(state, {
			_tag: "Cancel",
			accountId,
			threadId,
			requestId: "r_cancel_late",
			caller: device,
			migId,
			expectedEpoch: 1,
			nowMs: 1750,
		});
		expect(postReleaseCancel._tag).toBe("Rejected");
		if (postReleaseCancel._tag === "Rejected") {
			expect(postReleaseCancel.code).toBe("release_committed");
		}

		const commitRes = step({
			_tag: "Commit",
			accountId,
			threadId,
			requestId: "r8_a",
			caller: hostA,
			migId,
			expectedEpoch: 1,
			snapshotDigest: digest,
			verifiedByHostId: "host_B",
			nowMs: 1800,
		});
		if (commitRes._tag === "Applied") {
			expect(commitRes.receipt.key).toBe(
				arbiterCasKey({ migId, accountId, threadId, expectedEpoch: 1, snapshotDigest: digest }),
			);
		}
		expect(
			state.row?.state === "settled" && state.row.hostId === "host_B" && state.row.epoch === 2,
		).toBe(true);

		const commitReplay = applyArbiterOp(state, {
			_tag: "Commit",
			accountId,
			threadId,
			requestId: "r8_retry_different_id",
			caller: hostA,
			migId,
			expectedEpoch: 1,
			snapshotDigest: digest,
			verifiedByHostId: "host_B",
			nowMs: 1850,
		});
		expect(commitReplay._tag).toBe("Replayed");

		const commitConflict = applyArbiterOp(state, {
			_tag: "Commit",
			accountId,
			threadId,
			requestId: "r8_conflict",
			caller: hostB,
			migId,
			expectedEpoch: 1,
			snapshotDigest: digest,
			verifiedByHostId: "host_B",
			nowMs: 1860,
		});
		expect(commitConflict._tag).toBe("Rejected");
		if (commitConflict._tag === "Rejected") {
			expect(commitConflict.code).toBe("conflict");
		}

		step({
			_tag: "Activate",
			accountId,
			threadId,
			requestId: "r9",
			caller: hostB,
			migId,
			expectedEpoch: 2,
			activationHeadSeq: 12,
			nowMs: 1900,
		});
		step({
			_tag: "CleanUp",
			accountId,
			threadId,
			requestId: "r10",
			caller: hostB,
			migId,
			expectedEpoch: 2,
			sourceHostId: "host_A",
			drainedRows: 5,
			nowMs: 2000,
		});
		step({
			_tag: "Observe",
			accountId,
			threadId,
			requestId: "r11",
			caller: hostB,
			migId,
			expectedEpoch: 2,
			nowMs: 2100,
		});
		expect(state.row?.state === "settled" && state.row.teleportPhase === "M9_Observed").toBe(true);

		const duplicateCleanupFromSource = applyArbiterOp(state, {
			_tag: "CleanUp",
			accountId,
			threadId,
			requestId: "r10_from_source",
			caller: hostA,
			migId,
			expectedEpoch: 2,
			sourceHostId: "host_A",
			drainedRows: 5,
			nowMs: 2200,
		});
		expect(duplicateCleanupFromSource._tag).toBe("Replayed");
		expect(state.row?.state === "settled" && state.row.teleportPhase === "M9_Observed").toBe(true);
	});

	test("Keeper monotonic heartbeat, spend accounting, 80% alert, 100% budget pause, and budget increase unlock", () => {
		const handle = { provider: "e2b" as const, id: "sbx_e2b_1" };
		let state: KeeperMachineState = {
			accountId: "acct_1",
			sandboxId: "sbx_1",
			hostId: "host_1",
			keeperId: "kpr_1",
			provider: "e2b",
			keptBy: "self",
			sessionStore: "memory",
			pauseWhileLimited: true,
			handle: null,
			epoch: 1,
			generation: 1,
			state: "requested",
			substate: null,
			recipe: {
				stopped: "resume",
				missing: "checkpoint",
				spec: {
					image: { kind: "template", id: "tpl_1" },
					cpu: 2,
					memoryMb: 4096,
					labels: { accountId: "acct_1", sandboxId: "sbx_1", epoch: 1, purpose: "thread" },
					egress: { mode: "full" },
					lease: { ttlMs: 3_600_000, onExpiry: "pause" },
				},
			},
			grantSealed: { enc: "enc_1", sealed: "sealed_1" },
			sessionStartedAtMs: null,
			maxSessionMs: 3_600_000,
			lastBeatAtMs: null,
			lastCheckpoint: null,
			lastRelayExportAtMs: null,
			turnoverNotified85ForEpoch: null,
			nextAppointment: null,
			providerLast: null,
			budget: {
				currency: "USD",
				budgetMinor: 1000,
				spentMinor: 0,
				alerted80AtMs: null,
				paused100AtMs: null,
			},
			releaseAuthorizedAtMs: null,
			lossGap: null,
			receipts: {},
		};

		const apply = (op: Parameters<typeof applyKeeperOp>[1]) => {
			const res = applyKeeperOp(state, op);
			if (res._tag === "Applied") state = res.state;
			return res;
		};

		expect(
			apply({ _tag: "Provision", sandboxId: "sbx_1", epoch: 1, opId: "op1", handle, nowMs: 100 })
				._tag,
		).toBe("Applied");
		expect(
			apply({ _tag: "Bootstrap", sandboxId: "sbx_1", epoch: 1, opId: "op2", nowMs: 200 })._tag,
		).toBe("Applied");
		expect(
			apply({
				_tag: "MarkRunning",
				sandboxId: "sbx_1",
				epoch: 1,
				opId: "op3",
				substate: "busy",
				nowMs: 1000,
			})._tag,
		).toBe("Applied");

		expect(
			apply({
				_tag: "Heartbeat",
				sandboxId: "sbx_1",
				epoch: 1,
				opId: "hb1",
				handle,
				substate: "busy",
				nowMs: 5000,
			})._tag,
		).toBe("Applied");
		expect(state.lastBeatAtMs).toBe(5000);
		expect(
			apply({
				_tag: "Heartbeat",
				sandboxId: "sbx_1",
				epoch: 1,
				opId: "hb2",
				handle,
				substate: "idle",
				nowMs: 3000,
			})._tag,
		).toBe("Applied");
		expect(state.lastBeatAtMs).toBe(5000);
		expect(state.substate).toBe("busy");

		const spend80 = apply({
			_tag: "RecordSpend",
			sandboxId: "sbx_1",
			epoch: 1,
			opId: "sp1",
			spentMinor: 800,
			nowMs: 6000,
		});
		expect(spend80._tag).toBe("Applied");
		if (spend80._tag === "Applied") {
			expect(spend80.effects.some((e) => e._tag === "NotifyBudget80")).toBe(true);
		}

		const spend100 = apply({
			_tag: "RecordSpend",
			sandboxId: "sbx_1",
			epoch: 1,
			opId: "sp2",
			spentMinor: 1050,
			nowMs: 7000,
		});
		expect(spend100._tag).toBe("Applied");
		if (spend100._tag === "Applied") {
			expect(spend100.effects.some((e) => e._tag === "PauseForBudget100")).toBe(true);
		}
		expect(state.state).toBe("pausing");

		expect(
			apply({
				_tag: "MarkPaused",
				sandboxId: "sbx_1",
				epoch: 1,
				opId: "mp1",
				pauseKind: "memory",
				nowMs: 7500,
			})._tag,
		).toBe("Applied");
		const blockedResume = apply({
			_tag: "BeginResume",
			sandboxId: "sbx_1",
			epoch: 1,
			opId: "br1",
			nowMs: 8000,
		});
		expect(blockedResume._tag).toBe("Rejected");
		if (blockedResume._tag === "Rejected") {
			expect(blockedResume.code).toBe("budget_exhausted");
		}

		const raised = apply({
			_tag: "UpdateBudget",
			sandboxId: "sbx_1",
			epoch: 1,
			opId: "ub1",
			budgetMinor: 2000,
			nowMs: 8500,
		});
		expect(raised._tag).toBe("Applied");
		if (raised._tag === "Applied") {
			expect(raised.effects.some((e) => e._tag === "ResumeEligibleAfterBudgetIncrease")).toBe(true);
		}
		expect(
			apply({ _tag: "BeginResume", sandboxId: "sbx_1", epoch: 1, opId: "br2", nowMs: 9000 })._tag,
		).toBe("Applied");
	});

	test("Release R20 trial journal transitions and illegal transition / deadline / snapshot guards", () => {
		const snapSha = "c".repeat(64);
		const manifestSha = "d".repeat(64);
		const initial: TrialJournalEntry = {
			trialId: "trial_1",
			fromVersion: "1.0.0",
			toVersion: "1.1.0",
			phase: "staged",
			requestedBy: "cli",
			startedAtMs: 10_000,
			deadlineAtMs: 70_000,
			snapshotName: "host.sqlite.pre-1.1.0",
			manifestSha256: manifestSha,
			result: null,
		};

		const wrongId = transitionTrialJournal(initial, {
			_tag: "BeginStopping",
			trialId: "trial_other",
			nowMs: 11_000,
		});
		expect(wrongId._tag === "Rejected" && wrongId.code === "trial_id_mismatch").toBe(true);

		const skipToCommit = transitionTrialJournal(initial, {
			_tag: "Commit",
			trialId: "trial_1",
			nowMs: 11_000,
		});
		expect(
			skipToCommit._tag === "Rejected" && skipToCommit.code === "illegal_trial_transition",
		).toBe(true);

		const stopping = transitionTrialJournal(initial, {
			_tag: "BeginStopping",
			trialId: "trial_1",
			nowMs: 11_000,
		});
		expect(stopping._tag).toBe("Applied");
		if (stopping._tag !== "Applied") return;

		const missingSnap = transitionTrialJournal(stopping.entry, {
			_tag: "StartTrial",
			trialId: "trial_1",
			snapshotSha256: "not-hex",
			nowMs: 12_000,
		});
		expect(missingSnap._tag === "Rejected" && missingSnap.code === "snapshot_missing").toBe(true);

		const trial = transitionTrialJournal(stopping.entry, {
			_tag: "StartTrial",
			trialId: "trial_1",
			snapshotSha256: snapSha,
			nowMs: 12_000,
		});
		expect(trial._tag).toBe("Applied");
		if (trial._tag !== "Applied") return;

		const expiredPrepared = transitionTrialJournal(trial.entry, {
			_tag: "MarkPrepared",
			trialId: "trial_1",
			nowMs: 70_001,
		});
		expect(expiredPrepared._tag === "Rejected" && expiredPrepared.code === "trial_expired").toBe(
			true,
		);

		const prepared = transitionTrialJournal(trial.entry, {
			_tag: "MarkPrepared",
			trialId: "trial_1",
			nowMs: 20_000,
		});
		expect(prepared._tag).toBe("Applied");
		if (prepared._tag !== "Applied") return;

		const committed = transitionTrialJournal(prepared.entry, {
			_tag: "Commit",
			trialId: "trial_1",
			nowMs: 25_000,
		});
		expect(committed._tag).toBe("Applied");
		if (committed._tag !== "Applied") return;
		expect(committed.entry.phase).toBe("committed");

		const rollbackAfterCommit = transitionTrialJournal(committed.entry, {
			_tag: "Rollback",
			trialId: "trial_1",
			status: "failed",
			stderrTail: "",
			nowMs: 26_000,
		});
		expect(
			rollbackAfterCommit._tag === "Rejected" &&
				rollbackAfterCommit.code === "illegal_trial_transition",
		).toBe(true);

		const rolledBack = transitionTrialJournal(prepared.entry, {
			_tag: "Rollback",
			trialId: "trial_1",
			status: "health_failed",
			reason: "boot timeout",
			stderrTail: "err",
			nowMs: 26_000,
		});
		expect(rolledBack._tag).toBe("Applied");
		if (rolledBack._tag === "Applied") {
			expect(rolledBack.entry.phase).toBe("rolled_back");
		}
	});

	test("canonical Ed25519 release-signing and sync verification reject malformed JWKs, unexpected algs, private keys, and tampered signatures", async () => {
		const pair = await generateReleaseKeyPairEd25519("rel-test-1");
		const exportedJwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
		expect(ED25519_JWK_X_RE.test(exportedJwk.x ?? "")).toBe(true);

		const manifest = {
			version: "1.2.3",
			channel: "stable" as const,
			minFrom: "1.0.0",
			releasedAt: "2026-12-01T00:00:00Z",
			artefacts: [
				{
					target: "darwin-arm64" as const,
					url: "https://releases.example.com/hudson-1.2.3-darwin-arm64.tar.gz",
					sha256: "a".repeat(64),
					bytes: 1024,
				},
			] as const,
			notes: "release check",
		};
		const signature = await signReleaseManifestEd25519(manifest, pair.privateKey);

		for (const jwkVariant of [
			{ ...exportedJwk, kid: "k-ed25519", alg: "Ed25519" },
			{ ...exportedJwk, kid: "k-eddsa", alg: "EdDSA" },
			{ kty: "OKP", crv: "Ed25519", x: exportedJwk.x, kid: "k-omitted" },
		]) {
			const parsed = parseTrustedReleaseKeys(JSON.stringify([jwkVariant]));
			expect(parsed.length).toBe(1);
			const verified = await Effect.runPromise(
				verifySignedReleaseManifest({
					manifest,
					signature,
					trustedPublicKeys: parsed,
					expectedChannel: "stable",
				}),
			);
			expect(verified.verifiedKeyId).toBe(jwkVariant.kid);
		}

		for (const badEntry of [
			123,
			null,
			{ ...exportedJwk, d: "secret" },
			{ ...exportedJwk, alg: "RS256" },
			{ ...exportedJwk, x: "short" },
			{ ...exportedJwk, x: `${"A".repeat(42)}!` },
			{ ...exportedJwk, crv: "Ed448" },
		]) {
			expect(() => parseTrustedReleaseKeys(JSON.stringify([badEntry]))).toThrow();
		}

		const nodePair = generateKeyPairSync("ed25519");
		const pem = nodePair.publicKey.export({ format: "pem", type: "spki" }).toString();
		const spkiDer = new Uint8Array(nodePair.publicKey.export({ format: "der", type: "spki" }));
		const rawPub = spkiDer.subarray(12);
		const payload = new TextEncoder().encode("hudson-ed25519-sync-check");
		const nodeSig = new Uint8Array(nodeSign(null, payload, nodePair.privateKey));

		expect(ed25519Verify(pem, payload, nodeSig)).toBe(true);
		expect(ed25519Verify(spkiDer, payload, nodeSig)).toBe(true);
		expect(ed25519Verify(rawPub, payload, nodeSig)).toBe(true);

		const tamperedSig = new Uint8Array(nodeSig);
		tamperedSig[0] = (tamperedSig[0] ?? 0) ^ 0xff;
		expect(ed25519Verify(pem, payload, tamperedSig)).toBe(false);
		expect(ed25519Verify(pem, payload, nodeSig.subarray(0, 63))).toBe(false);
		expect(ed25519Verify("not-a-pem", payload, nodeSig)).toBe(false);

		expect(() => decodeReleaseSignature("")).toThrow();
		expect(() => decodeReleaseSignature("AAAA AAAA")).toThrow();
		expect(() => decodeReleaseSignature("AAAA/w")).toThrow();
		expect(decodeReleaseSignature("AAAA/w==")).toEqual(new Uint8Array([0, 0, 0, 255]));
		expect(decodeReleaseSignature("AAAA_w")).toEqual(new Uint8Array([0, 0, 0, 255]));
		const forged: JsonWebKey = JSON.parse(
			'{"type":"public","algorithm":{"name":"Ed25519"},"usages":["verify"]}',
		);
		expect(Exit.isFailure(Effect.runSyncExit(importTrustedEd25519PublicKey(forged)))).toBe(true);
	});
});

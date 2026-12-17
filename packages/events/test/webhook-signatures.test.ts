import { beforeAll, describe, expect, test } from "bun:test";
import { hexEncode, hmacSha256, randomBytes, toOwnedBytes } from "@hudson/protocol/crypto";
import { EventId, EventSourceId, ProjectId } from "@hudson/protocol/ids";
import { encodeUlidFromParts } from "@hudson/shared/identity";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { exportJWK, type JWK, SignJWT } from "jose";
import {
	type DraftContext,
	emailRoutingRequest,
	ingressRequest,
	intakeDispositionResponse,
	makeEventIngressRegistry,
	type SourceFetch,
	type VerifiedSource,
} from "../src/index.ts";

const utf8 = new TextEncoder();

function encodeBase64(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64");
}

function encodeBase64Url(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64url");
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	let total = 0;
	for (const part of parts) total += part.byteLength;
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

function flipLastByteInJsonString(bytes: Uint8Array, needle: string): Uint8Array<ArrayBuffer> {
	const copy = toOwnedBytes(bytes);
	const text = new TextDecoder().decode(copy);
	const idx = text.indexOf(needle);
	if (idx < 0) {
		throw new Error(`Missing tamper target ${needle}`);
	}
	const targetIdx = idx + needle.length - 1;
	copy[targetIdx] = (copy[targetIdx] ?? 0) ^ 0x01;
	return copy;
}

function derLength(length: number): Uint8Array {
	if (length < 0x80) return new Uint8Array([length]);
	const bytes: number[] = [];
	let remaining = length;
	while (remaining > 0) {
		bytes.unshift(remaining & 0xff);
		remaining >>= 8;
	}
	return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Uint8Array): Uint8Array<ArrayBuffer> {
	return concatBytes([new Uint8Array([tag]), derLength(content.byteLength), content]);
}

function derSequence(...items: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	return derTag(0x30, concatBytes(items));
}

function derSet(...items: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	return derTag(0x31, concatBytes(items));
}

function derInteger(bytes: readonly number[]): Uint8Array<ArrayBuffer> {
	const raw = new Uint8Array(bytes);
	const needsPad = (raw[0] ?? 0) >= 0x80;
	return derTag(0x02, needsPad ? concatBytes([new Uint8Array([0]), raw]) : raw);
}

function derBitString(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
	return derTag(0x03, concatBytes([new Uint8Array([0]), bytes]));
}

function derOid(bytes: readonly number[]): Uint8Array<ArrayBuffer> {
	return derTag(0x06, new Uint8Array(bytes));
}

function derUtf8String(value: string): Uint8Array<ArrayBuffer> {
	return derTag(0x0c, utf8.encode(value));
}

function derUtcTime(value: string): Uint8Array<ArrayBuffer> {
	return derTag(0x17, utf8.encode(value));
}

async function generateRsaX509Pem(commonName: string): Promise<{
	readonly privateKey: CryptoKey;
	readonly publicKey: CryptoKey;
	readonly pem: string;
}> {
	const pair = (await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
	const sha256WithRsaAlg = derSequence(
		derOid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]),
		derTag(0x05, new Uint8Array(0)),
	);
	const name = derSequence(
		derSet(derSequence(derOid([0x55, 0x04, 0x03]), derUtf8String(commonName))),
	);
	const validity = derSequence(derUtcTime("250101000000Z"), derUtcTime("350101000000Z"));
	const tbs = derSequence(
		derTag(0xa0, derInteger([2])),
		derInteger([0x01, 0x02, 0x03, 0x04]),
		sha256WithRsaAlg,
		name,
		validity,
		name,
		spki,
	);
	const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, tbs));
	const certDer = derSequence(tbs, sha256WithRsaAlg, derBitString(sig));
	const b64 = encodeBase64(certDer);
	const lines = b64.match(/.{1,64}/gu) ?? [];
	const pem = `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----\n`;
	return { privateKey: pair.privateKey, publicKey: pair.publicKey, pem };
}

async function hmacDigestHex(
	algorithm: "SHA-256" | "SHA-384" | "SHA-512",
	secret: Uint8Array,
	body: Uint8Array,
): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		toOwnedBytes(secret),
		{ name: "HMAC", hash: algorithm },
		false,
		["sign"],
	);
	const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, toOwnedBytes(body)));
	return hexEncode(sig);
}

async function hmacDigestBase64(
	algorithm: "SHA-256" | "SHA-384" | "SHA-512",
	secret: Uint8Array,
	body: Uint8Array,
): Promise<string> {
	const key = await crypto.subtle.importKey(
		"raw",
		toOwnedBytes(secret),
		{ name: "HMAC", hash: algorithm },
		false,
		["sign"],
	);
	const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, toOwnedBytes(body)));
	return encodeBase64(sig);
}

function makeUlid(seed: number): string {
	return encodeUlidFromParts(1_700_000_000_000, BigInt(seed));
}

const TEST_PROJECT = Schema.decodeSync(ProjectId)(`proj_${makeUlid(1)}`);
const TEST_SOURCE = Schema.decodeSync(EventSourceId)(`src_${makeUlid(3)}`);
let eventSeq = 1000;

const draftContext: DraftContext = {
	targetId: TEST_PROJECT,
	sourceId: TEST_SOURCE,
	sourceKind: "webhook",
	provenance: "signed",
	newEventId: () => Schema.decodeSync(EventId)(`ev_${makeUlid(++eventSeq)}`),
	payload: async (bytes) => ({ inline: bytes }),
};

const NOW_MS = 1_764_547_200_000;
const NOW_SEC = Math.floor(NOW_MS / 1_000);

describe("Webhook ingress signature verification across all 9 remaining remote event sources", () => {
	let pubsubKeys: { readonly kid: string; readonly privateKey: CryptoKey; readonly jwk: JWK };
	let pubsubWrongKeys: { readonly kid: string; readonly privateKey: CryptoKey; readonly jwk: JWK };
	let snsCert: { readonly privateKey: CryptoKey; readonly pem: string; readonly url: string };
	let snsWrongKey: CryptoKey;

	beforeAll(async () => {
		const primaryPair = (await crypto.subtle.generateKey(
			{
				name: "RSASSA-PKCS1-v1_5",
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: "SHA-256",
			},
			true,
			["sign", "verify"],
		)) as CryptoKeyPair;
		const secondaryPair = (await crypto.subtle.generateKey(
			{
				name: "RSASSA-PKCS1-v1_5",
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: "SHA-256",
			},
			true,
			["sign", "verify"],
		)) as CryptoKeyPair;
		const primaryJwk = await exportJWK(primaryPair.publicKey);
		const secondaryJwk = await exportJWK(secondaryPair.publicKey);
		pubsubKeys = {
			kid: `pubsub-kid-${hexEncode(randomBytes(6))}`,
			privateKey: primaryPair.privateKey,
			jwk: { ...primaryJwk, kid: "placeholder", alg: "RS256", use: "sig" },
		};
		pubsubKeys.jwk.kid = pubsubKeys.kid;
		pubsubWrongKeys = {
			kid: pubsubKeys.kid,
			privateKey: secondaryPair.privateKey,
			jwk: { ...secondaryJwk, kid: pubsubKeys.kid, alg: "RS256", use: "sig" },
		};

		const certInfo = await generateRsaX509Pem("sns.us-east-1.amazonaws.com");
		snsCert = {
			privateKey: certInfo.privateKey,
			pem: certInfo.pem,
			url: `https://sns.us-east-1.amazonaws.com/SimpleNotificationService-${hexEncode(randomBytes(16))}.pem`,
		};
		snsWrongKey = secondaryPair.privateKey;
	});

	async function dispatch(
		registry: ReturnType<typeof makeEventIngressRegistry>,
		provider: string,
		url: string,
		headers: Record<string, string>,
		body: Uint8Array<ArrayBuffer>,
		credentials: readonly VerifiedSource[],
		receivedAt = NOW_MS,
	) {
		const request = ingressRequest(new Request(url, { method: "POST", headers }), body, receivedAt);
		const disposition = await Effect.runPromise(
			registry.handleRequest({
				provider,
				request,
				credentials,
				context: draftContext,
			}),
		);
		const response = intakeDispositionResponse(disposition);
		return { disposition, response };
	}

	test("sentry rejects missing, stale, tampered, wrong-secret, and malformed signatures while accepting valid requests", async () => {
		const registry = makeEventIngressRegistry();
		const secret = randomBytes(32);
		const wrongSecret = randomBytes(32);
		const body = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					action: "created",
					organization: { slug: "hudson" },
					data: {
						issue: {
							id: "98765",
							title: "Unhandled rejection in worker",
							level: "error",
							web_url: "https://hudson.sentry.io/issues/98765/",
						},
					},
				}),
			),
		);
		const sig = hexEncode(hmacSha256(secret, body));
		const creds: readonly VerifiedSource[] = [{ secret, config: {} }];
		const url = "https://hooks.hudson.local/sentry";

		const valid = await dispatch(
			registry,
			"sentry",
			url,
			{
				"Sentry-Hook-Timestamp": String(NOW_SEC),
				"Sentry-Hook-Signature": sig,
				"Sentry-Hook-Resource": "issue",
				"Request-ID": "req_sentry_1",
			},
			body,
			creds,
		);
		expect(valid.disposition.kind).toBe("accepted");
		expect(valid.response.status).toBe(200);

		const missingSig = await dispatch(
			registry,
			"sentry",
			url,
			{
				"Sentry-Hook-Timestamp": String(NOW_SEC),
				"Sentry-Hook-Resource": "issue",
				"Request-ID": "req_sentry_2",
			},
			body,
			creds,
		);
		expect(missingSig.disposition.kind).toBe("unauthorized");
		expect(missingSig.response.status).toBe(401);

		const missingTs = await dispatch(
			registry,
			"sentry",
			url,
			{
				"Sentry-Hook-Signature": sig,
				"Sentry-Hook-Resource": "issue",
				"Request-ID": "req_sentry_3",
			},
			body,
			creds,
		);
		expect(missingTs.disposition.kind).toBe("unauthorized");
		expect(missingTs.response.status).toBe(401);

		const nonNumericTs = await dispatch(
			registry,
			"sentry",
			url,
			{
				"Sentry-Hook-Timestamp": "not-a-timestamp",
				"Sentry-Hook-Signature": sig,
				"Sentry-Hook-Resource": "issue",
				"Request-ID": "req_sentry_4",
			},
			body,
			creds,
		);
		expect(nonNumericTs.disposition.kind).toBe("unauthorized");
		expect(nonNumericTs.response.status).toBe(401);

		for (const staleTs of [NOW_SEC - 301, NOW_SEC + 301]) {
			const stale = await dispatch(
				registry,
				"sentry",
				url,
				{
					"Sentry-Hook-Timestamp": String(staleTs),
					"Sentry-Hook-Signature": sig,
					"Sentry-Hook-Resource": "issue",
					"Request-ID": `req_sentry_stale_${staleTs}`,
				},
				body,
				creds,
			);
			expect(stale.disposition.kind).toBe("unauthorized");
			expect(stale.response.status).toBe(401);
		}

		const tampered = flipLastByteInJsonString(body, "Unhandled rejection in worker");
		const tamperedRes = await dispatch(
			registry,
			"sentry",
			url,
			{
				"Sentry-Hook-Timestamp": String(NOW_SEC),
				"Sentry-Hook-Signature": sig,
				"Sentry-Hook-Resource": "issue",
				"Request-ID": "req_sentry_5",
			},
			tampered,
			creds,
		);
		expect(tamperedRes.disposition.kind).toBe("unauthorized");
		expect(tamperedRes.response.status).toBe(401);

		const wrongSecretRes = await dispatch(
			registry,
			"sentry",
			url,
			{
				"Sentry-Hook-Timestamp": String(NOW_SEC),
				"Sentry-Hook-Signature": sig,
				"Sentry-Hook-Resource": "issue",
				"Request-ID": "req_sentry_6",
			},
			body,
			[{ secret: wrongSecret, config: {} }],
		);
		expect(wrongSecretRes.disposition.kind).toBe("unauthorized");
		expect(wrongSecretRes.response.status).toBe(401);

		for (const malformedSig of ["not-hex!", "deadbeef", `${"z".repeat(64)}`]) {
			const malformed = await dispatch(
				registry,
				"sentry",
				url,
				{
					"Sentry-Hook-Timestamp": String(NOW_SEC),
					"Sentry-Hook-Signature": malformedSig,
					"Sentry-Hook-Resource": "issue",
					"Request-ID": "req_sentry_7",
				},
				body,
				creds,
			);
			expect(malformed.disposition.kind).toBe("unauthorized");
			expect(malformed.response.status).toBe(401);
		}
	});

	test("linear rejects missing, tampered, wrong-secret, stale-timestamp, and malformed signatures while accepting valid requests", async () => {
		const registry = makeEventIngressRegistry();
		const secret = randomBytes(32);
		const wrongSecret = randomBytes(32);
		const creds: readonly VerifiedSource[] = [{ secret, config: {} }];
		const url = "https://hooks.hudson.local/linear";
		const makePayload = (extra: Record<string, unknown>) =>
			toOwnedBytes(
				utf8.encode(
					JSON.stringify({
						type: "Issue",
						action: "create",
						data: {
							id: "iss_lin_1",
							identifier: "ENG-42",
							title: "Investigate webhook latency",
							priority: 2,
						},
						...extra,
					}),
				),
			);

		const validBody = makePayload({ webhookTimestamp: NOW_MS });
		const validSig = hexEncode(hmacSha256(secret, validBody));

		const valid = await dispatch(
			registry,
			"linear",
			url,
			{ "Linear-Signature": validSig, "Linear-Delivery": "deliv_lin_1" },
			validBody,
			creds,
		);
		expect(valid.disposition.kind).toBe("accepted");
		expect(valid.response.status).toBe(200);

		const missingSig = await dispatch(
			registry,
			"linear",
			url,
			{ "Linear-Delivery": "deliv_lin_2" },
			validBody,
			creds,
		);
		expect(missingSig.disposition.kind).toBe("unauthorized");
		expect(missingSig.response.status).toBe(401);

		const tampered = flipLastByteInJsonString(validBody, "Investigate webhook latency");
		const tamperedRes = await dispatch(
			registry,
			"linear",
			url,
			{ "Linear-Signature": validSig, "Linear-Delivery": "deliv_lin_3" },
			tampered,
			creds,
		);
		expect(tamperedRes.disposition.kind).toBe("unauthorized");
		expect(tamperedRes.response.status).toBe(401);

		const wrongSecretRes = await dispatch(
			registry,
			"linear",
			url,
			{ "Linear-Signature": validSig, "Linear-Delivery": "deliv_lin_4" },
			validBody,
			[{ secret: wrongSecret, config: {} }],
		);
		expect(wrongSecretRes.disposition.kind).toBe("unauthorized");
		expect(wrongSecretRes.response.status).toBe(401);

		for (const badTs of [NOW_MS - 61_000, NOW_MS + 61_000]) {
			const staleBody = makePayload({ webhookTimestamp: badTs });
			const staleSig = hexEncode(hmacSha256(secret, staleBody));
			const staleRes = await dispatch(
				registry,
				"linear",
				url,
				{ "Linear-Signature": staleSig, "Linear-Delivery": `deliv_lin_stale_${badTs}` },
				staleBody,
				creds,
			);
			expect(staleRes.disposition.kind).toBe("unauthorized");
			expect(staleRes.response.status).toBe(401);
		}

		const noTsBody = makePayload({});
		const noTsSig = hexEncode(hmacSha256(secret, noTsBody));
		const noTsRes = await dispatch(
			registry,
			"linear",
			url,
			{ "Linear-Signature": noTsSig, "Linear-Delivery": "deliv_lin_no_ts" },
			noTsBody,
			creds,
		);
		expect(noTsRes.disposition.kind).toBe("unauthorized");
		expect(noTsRes.response.status).toBe(401);

		for (const malformedSig of ["bad", "zzzz", `${"a".repeat(63)}`]) {
			const malformedRes = await dispatch(
				registry,
				"linear",
				url,
				{ "Linear-Signature": malformedSig, "Linear-Delivery": "deliv_lin_bad" },
				validBody,
				creds,
			);
			expect(malformedRes.disposition.kind).toBe("unauthorized");
			expect(malformedRes.response.status).toBe(401);
		}
	});

	test("stripe rejects missing, tampered, wrong-secret, stale, duplicate-timestamp, and malformed signatures while accepting valid requests", async () => {
		const registry = makeEventIngressRegistry();
		const secret = randomBytes(32);
		const wrongSecret = randomBytes(32);
		const creds: readonly VerifiedSource[] = [{ secret, config: {} }];
		const url = "https://hooks.hudson.local/stripe";
		const body = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					id: "evt_stripe_1",
					type: "invoice.payment_failed",
					created: NOW_SEC,
					data: {
						object: {
							id: "in_123",
							amount_due: 2500,
							currency: "usd",
							status: "open",
							description: "Monthly invoice failed",
						},
					},
				}),
			),
		);
		const signStripe = (ts: number, payload: Uint8Array, key: Uint8Array) =>
			hexEncode(hmacSha256(key, concatBytes([utf8.encode(`${ts}.`), payload])));
		const validV1 = signStripe(NOW_SEC, body, secret);

		const valid = await dispatch(
			registry,
			"stripe",
			url,
			{ "Stripe-Signature": `t=${NOW_SEC},v1=${validV1}` },
			body,
			creds,
		);
		expect(valid.disposition.kind).toBe("accepted");
		expect(valid.response.status).toBe(200);

		const missingSig = await dispatch(registry, "stripe", url, {}, body, creds);
		expect(missingSig.disposition.kind).toBe("unauthorized");
		expect(missingSig.response.status).toBe(401);

		const tampered = flipLastByteInJsonString(body, "Monthly invoice failed");
		const tamperedRes = await dispatch(
			registry,
			"stripe",
			url,
			{ "Stripe-Signature": `t=${NOW_SEC},v1=${validV1}` },
			tampered,
			creds,
		);
		expect(tamperedRes.disposition.kind).toBe("unauthorized");
		expect(tamperedRes.response.status).toBe(401);

		const wrongSecretRes = await dispatch(
			registry,
			"stripe",
			url,
			{ "Stripe-Signature": `t=${NOW_SEC},v1=${validV1}` },
			body,
			[{ secret: wrongSecret, config: {} }],
		);
		expect(wrongSecretRes.disposition.kind).toBe("unauthorized");
		expect(wrongSecretRes.response.status).toBe(401);

		for (const staleTs of [NOW_SEC - 301, NOW_SEC + 301]) {
			const staleV1 = signStripe(staleTs, body, secret);
			const staleRes = await dispatch(
				registry,
				"stripe",
				url,
				{ "Stripe-Signature": `t=${staleTs},v1=${staleV1}` },
				body,
				creds,
			);
			expect(staleRes.disposition.kind).toBe("unauthorized");
			expect(staleRes.response.status).toBe(401);
		}

		const dupTs = await dispatch(
			registry,
			"stripe",
			url,
			{ "Stripe-Signature": `t=${NOW_SEC},t=${NOW_SEC},v1=${validV1}` },
			body,
			creds,
		);
		expect(dupTs.disposition.kind).toBe("unauthorized");
		expect(dupTs.response.status).toBe(401);

		for (const malformedHeader of [
			`t=${NOW_SEC},v1=not-hex`,
			`t=${NOW_SEC},v1=deadbeef`,
			`t=abc,v1=${validV1}`,
		]) {
			const malformed = await dispatch(
				registry,
				"stripe",
				url,
				{ "Stripe-Signature": malformedHeader },
				body,
				creds,
			);
			expect(malformed.disposition.kind).toBe("unauthorized");
			expect(malformed.response.status).toBe(401);
		}
	});

	test("generic_hmac rejects missing, tampered, wrong-secret, stale-timestamp, and malformed signatures across sha256/hex and sha512/base64", async () => {
		const registry = makeEventIngressRegistry();
		const secret = randomBytes(32);
		const wrongSecret = randomBytes(32);
		const url = "https://hooks.hudson.local/generic";
		const body = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					type: "deploy.finished",
					entity: "api-server",
					title: "Deploy api-server completed",
				}),
			),
		);

		const hexConfig = {
			header: "x-webhook-sig",
			prefix: "sha256=",
			encoding: "hex",
			algorithm: "sha256",
			timestampHeader: "x-webhook-timestamp",
		};
		const hexCreds: readonly VerifiedSource[] = [{ secret, config: hexConfig }];
		const validHexSig = `sha256=${hexEncode(hmacSha256(secret, body))}`;

		const validHex = await dispatch(
			registry,
			"generic_hmac",
			url,
			{ "x-webhook-sig": validHexSig, "x-webhook-timestamp": String(NOW_SEC) },
			body,
			hexCreds,
		);
		expect(validHex.disposition.kind).toBe("accepted");
		expect(validHex.response.status).toBe(202);

		const missingHex = await dispatch(
			registry,
			"generic_hmac",
			url,
			{ "x-webhook-timestamp": String(NOW_SEC) },
			body,
			hexCreds,
		);
		expect(missingHex.disposition.kind).toBe("unauthorized");
		expect(missingHex.response.status).toBe(401);

		const missingPrefix = await dispatch(
			registry,
			"generic_hmac",
			url,
			{
				"x-webhook-sig": hexEncode(hmacSha256(secret, body)),
				"x-webhook-timestamp": String(NOW_SEC),
			},
			body,
			hexCreds,
		);
		expect(missingPrefix.disposition.kind).toBe("unauthorized");
		expect(missingPrefix.response.status).toBe(401);

		const tamperedHex = flipLastByteInJsonString(body, "Deploy api-server completed");
		const tamperedHexRes = await dispatch(
			registry,
			"generic_hmac",
			url,
			{ "x-webhook-sig": validHexSig, "x-webhook-timestamp": String(NOW_SEC) },
			tamperedHex,
			hexCreds,
		);
		expect(tamperedHexRes.disposition.kind).toBe("unauthorized");
		expect(tamperedHexRes.response.status).toBe(401);

		const wrongSecretHex = await dispatch(
			registry,
			"generic_hmac",
			url,
			{ "x-webhook-sig": validHexSig, "x-webhook-timestamp": String(NOW_SEC) },
			body,
			[{ secret: wrongSecret, config: hexConfig }],
		);
		expect(wrongSecretHex.disposition.kind).toBe("unauthorized");
		expect(wrongSecretHex.response.status).toBe(401);

		for (const staleTs of [NOW_SEC - 301, NOW_SEC + 301]) {
			const staleRes = await dispatch(
				registry,
				"generic_hmac",
				url,
				{ "x-webhook-sig": validHexSig, "x-webhook-timestamp": String(staleTs) },
				body,
				hexCreds,
			);
			expect(staleRes.disposition.kind).toBe("unauthorized");
			expect(staleRes.response.status).toBe(401);
		}

		for (const malformedHex of ["sha256=not-hex!", "sha256=abc", "sha256=deadbeef"]) {
			const malformedRes = await dispatch(
				registry,
				"generic_hmac",
				url,
				{ "x-webhook-sig": malformedHex, "x-webhook-timestamp": String(NOW_SEC) },
				body,
				hexCreds,
			);
			expect(malformedRes.disposition.kind).toBe("unauthorized");
			expect(malformedRes.response.status).toBe(401);
		}

		const sha512Config = {
			header: "x-webhook-sig-512",
			encoding: "base64",
			algorithm: "sha512",
		};
		const sha512Creds: readonly VerifiedSource[] = [{ secret, config: sha512Config }];
		const validB64Sig = await hmacDigestBase64("SHA-512", secret, body);

		const validB64 = await dispatch(
			registry,
			"generic_hmac",
			url,
			{ "x-webhook-sig-512": validB64Sig },
			body,
			sha512Creds,
		);
		expect(validB64.disposition.kind).toBe("accepted");
		expect(validB64.response.status).toBe(202);

		const tamperedB64Res = await dispatch(
			registry,
			"generic_hmac",
			url,
			{ "x-webhook-sig-512": validB64Sig },
			tamperedHex,
			sha512Creds,
		);
		expect(tamperedB64Res.disposition.kind).toBe("unauthorized");
		expect(tamperedB64Res.response.status).toBe(401);

		const wrongSecretB64 = await dispatch(
			registry,
			"generic_hmac",
			url,
			{ "x-webhook-sig-512": validB64Sig },
			body,
			[{ secret: wrongSecret, config: sha512Config }],
		);
		expect(wrongSecretB64.disposition.kind).toBe("unauthorized");
		expect(wrongSecretB64.response.status).toBe(401);

		for (const malformedB64 of [
			"***not-base64***",
			"abc",
			await hmacDigestHex("SHA-512", secret, body),
		]) {
			const malformedB64Res = await dispatch(
				registry,
				"generic_hmac",
				url,
				{ "x-webhook-sig-512": malformedB64 },
				body,
				sha512Creds,
			);
			expect(malformedB64Res.disposition.kind).toBe("unauthorized");
			expect(malformedB64Res.response.status).toBe(401);
		}
	});

	test("eventbridge rejects missing, wrong-token, and wrong-secret headers, and rejects malformed JSON with 400", async () => {
		const registry = makeEventIngressRegistry();
		const tokenString = `eb-secret-${hexEncode(randomBytes(16))}`;
		const secret = toOwnedBytes(utf8.encode(tokenString));
		const wrongSecret = toOwnedBytes(utf8.encode(`eb-wrong-${hexEncode(randomBytes(16))}`));
		const config = { header: "x-eventbridge-secret" };
		const creds: readonly VerifiedSource[] = [{ secret, config }];
		const url = "https://hooks.hudson.local/eventbridge";
		const body = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					id: "eb-event-1",
					"detail-type": "EC2 Instance State-change Notification",
					source: "aws.ec2",
					region: "us-east-1",
					time: new Date(NOW_MS).toISOString(),
					detail: { resource: "i-0123456789abcdef0", state: { value: "running" } },
				}),
			),
		);

		const valid = await dispatch(
			registry,
			"eventbridge",
			url,
			{ "x-eventbridge-secret": tokenString },
			body,
			creds,
		);
		expect(valid.disposition.kind).toBe("accepted");
		expect(valid.response.status).toBe(200);

		const missingHeader = await dispatch(registry, "eventbridge", url, {}, body, creds);
		expect(missingHeader.disposition.kind).toBe("unauthorized");
		expect(missingHeader.response.status).toBe(401);

		const wrongToken = await dispatch(
			registry,
			"eventbridge",
			url,
			{ "x-eventbridge-secret": `${tokenString}-bad` },
			body,
			creds,
		);
		expect(wrongToken.disposition.kind).toBe("unauthorized");
		expect(wrongToken.response.status).toBe(401);

		const wrongSecretRes = await dispatch(
			registry,
			"eventbridge",
			url,
			{ "x-eventbridge-secret": tokenString },
			body,
			[{ secret: wrongSecret, config }],
		);
		expect(wrongSecretRes.disposition.kind).toBe("unauthorized");
		expect(wrongSecretRes.response.status).toBe(401);

		const malformedJson = await dispatch(
			registry,
			"eventbridge",
			url,
			{ "x-eventbridge-secret": tokenString },
			toOwnedBytes(utf8.encode("{not-json")),
			creds,
		);
		expect(malformedJson.disposition.kind).toBe("malformed");
		expect(malformedJson.response.status).toBe(400);
	});

	test("stdwebhooks rejects missing headers, tampered body, wrong secret, stale timestamps, and malformed base64 signatures", async () => {
		const registry = makeEventIngressRegistry();
		const rawKey = randomBytes(32);
		const wrongKey = randomBytes(32);
		const secret = toOwnedBytes(utf8.encode(`whsec_${encodeBase64(rawKey)}`));
		const wrongSecret = toOwnedBytes(utf8.encode(`whsec_${encodeBase64(wrongKey)}`));
		const creds: readonly VerifiedSource[] = [{ secret, config: {} }];
		const url = "https://hooks.hudson.local/stdwebhooks";
		const msgId = "msg_std_001";
		const body = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					type: "order.created",
					entity: "order-99",
					title: "Order 99 created",
				}),
			),
		);
		const signStd = (id: string, ts: number, payload: Uint8Array, key: Uint8Array) =>
			`v1,${encodeBase64(hmacSha256(key, concatBytes([utf8.encode(`${id}.${ts}.`), payload])))}`;
		const validSig = signStd(msgId, NOW_SEC, body, rawKey);

		const valid = await dispatch(
			registry,
			"stdwebhooks",
			url,
			{
				"webhook-id": msgId,
				"webhook-timestamp": String(NOW_SEC),
				"webhook-signature": validSig,
			},
			body,
			creds,
		);
		expect(valid.disposition.kind).toBe("accepted");
		expect(valid.response.status).toBe(200);

		const missingSig = await dispatch(
			registry,
			"stdwebhooks",
			url,
			{ "webhook-id": msgId, "webhook-timestamp": String(NOW_SEC) },
			body,
			creds,
		);
		expect(missingSig.disposition.kind).toBe("unauthorized");
		expect(missingSig.response.status).toBe(401);

		const missingId = await dispatch(
			registry,
			"stdwebhooks",
			url,
			{ "webhook-timestamp": String(NOW_SEC), "webhook-signature": validSig },
			body,
			creds,
		);
		expect(missingId.disposition.kind).toBe("unauthorized");
		expect(missingId.response.status).toBe(401);

		const missingTs = await dispatch(
			registry,
			"stdwebhooks",
			url,
			{ "webhook-id": msgId, "webhook-signature": validSig },
			body,
			creds,
		);
		expect(missingTs.disposition.kind).toBe("unauthorized");
		expect(missingTs.response.status).toBe(401);

		const tampered = flipLastByteInJsonString(body, "Order 99 created");
		const tamperedRes = await dispatch(
			registry,
			"stdwebhooks",
			url,
			{
				"webhook-id": msgId,
				"webhook-timestamp": String(NOW_SEC),
				"webhook-signature": validSig,
			},
			tampered,
			creds,
		);
		expect(tamperedRes.disposition.kind).toBe("unauthorized");
		expect(tamperedRes.response.status).toBe(401);

		const wrongSecretRes = await dispatch(
			registry,
			"stdwebhooks",
			url,
			{
				"webhook-id": msgId,
				"webhook-timestamp": String(NOW_SEC),
				"webhook-signature": validSig,
			},
			body,
			[{ secret: wrongSecret, config: {} }],
		);
		expect(wrongSecretRes.disposition.kind).toBe("unauthorized");
		expect(wrongSecretRes.response.status).toBe(401);

		for (const staleTs of [NOW_SEC - 301, NOW_SEC + 301]) {
			const staleSig = signStd(msgId, staleTs, body, rawKey);
			const staleRes = await dispatch(
				registry,
				"stdwebhooks",
				url,
				{
					"webhook-id": msgId,
					"webhook-timestamp": String(staleTs),
					"webhook-signature": staleSig,
				},
				body,
				creds,
			);
			expect(staleRes.disposition.kind).toBe("unauthorized");
			expect(staleRes.response.status).toBe(401);
		}

		for (const malformedSig of ["v1,***not-base64***", "v1,abc", "v2,AAAA"]) {
			const malformedRes = await dispatch(
				registry,
				"stdwebhooks",
				url,
				{
					"webhook-id": msgId,
					"webhook-timestamp": String(NOW_SEC),
					"webhook-signature": malformedSig,
				},
				body,
				creds,
			);
			expect(malformedRes.disposition.kind).toBe("unauthorized");
			expect(malformedRes.response.status).toBe(401);
		}
	});

	test("graph rejects missing clientState, wrong secret, expired subscription, partial multi-item failures, and malformed JSON", async () => {
		const registry = makeEventIngressRegistry();
		const clientState = `graph-state-${hexEncode(randomBytes(16))}`;
		const secret = toOwnedBytes(utf8.encode(clientState));
		const wrongSecret = toOwnedBytes(utf8.encode(`graph-wrong-${hexEncode(randomBytes(16))}`));
		const creds: readonly VerifiedSource[] = [{ secret, config: {} }];
		const url = "https://hooks.hudson.local/graph";
		const futureIso = new Date(NOW_MS + 3_600_000).toISOString();
		const pastIso = new Date(NOW_MS - 1_000).toISOString();

		const validBody = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					value: [
						{
							subscriptionId: "sub_graph_1",
							changeType: "updated",
							resource: "Users/alice/messages/m1",
							resourceData: { id: "m1" },
							clientState,
							subscriptionExpirationDateTime: futureIso,
						},
					],
				}),
			),
		);
		const valid = await dispatch(registry, "graph", url, {}, validBody, creds);
		expect(valid.disposition.kind).toBe("accepted");
		expect(valid.response.status).toBe(202);

		const missingState = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					value: [
						{
							subscriptionId: "sub_graph_1",
							changeType: "updated",
							resource: "Users/alice/messages/m1",
							resourceData: { id: "m1" },
							subscriptionExpirationDateTime: futureIso,
						},
					],
				}),
			),
		);
		const missingRes = await dispatch(registry, "graph", url, {}, missingState, creds);
		expect(missingRes.disposition.kind).toBe("unauthorized");
		expect(missingRes.response.status).toBe(401);

		const wrongSecretRes = await dispatch(registry, "graph", url, {}, validBody, [
			{ secret: wrongSecret, config: {} },
		]);
		expect(wrongSecretRes.disposition.kind).toBe("unauthorized");
		expect(wrongSecretRes.response.status).toBe(401);

		const expiredBody = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					value: [
						{
							subscriptionId: "sub_graph_1",
							changeType: "updated",
							resource: "Users/alice/messages/m1",
							resourceData: { id: "m1" },
							clientState,
							subscriptionExpirationDateTime: pastIso,
						},
					],
				}),
			),
		);
		const expiredRes = await dispatch(registry, "graph", url, {}, expiredBody, creds);
		expect(expiredRes.disposition.kind).toBe("unauthorized");
		expect(expiredRes.response.status).toBe(401);

		const secondBadState = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					value: [
						{
							subscriptionId: "sub_graph_1",
							changeType: "updated",
							resource: "Users/alice/messages/m1",
							resourceData: { id: "m1" },
							clientState,
							subscriptionExpirationDateTime: futureIso,
						},
						{
							subscriptionId: "sub_graph_1",
							changeType: "updated",
							resource: "Users/alice/messages/m2",
							resourceData: { id: "m2" },
							clientState: `${clientState}-tampered`,
							subscriptionExpirationDateTime: futureIso,
						},
					],
				}),
			),
		);
		const secondBadRes = await dispatch(registry, "graph", url, {}, secondBadState, creds);
		expect(secondBadRes.disposition.kind).toBe("unauthorized");
		expect(secondBadRes.response.status).toBe(401);

		const secondExpired = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					value: [
						{
							subscriptionId: "sub_graph_1",
							changeType: "updated",
							resource: "Users/alice/messages/m1",
							resourceData: { id: "m1" },
							clientState,
							subscriptionExpirationDateTime: futureIso,
						},
						{
							subscriptionId: "sub_graph_1",
							changeType: "updated",
							resource: "Users/alice/messages/m2",
							resourceData: { id: "m2" },
							clientState,
							subscriptionExpirationDateTime: pastIso,
						},
					],
				}),
			),
		);
		const secondExpiredRes = await dispatch(registry, "graph", url, {}, secondExpired, creds);
		expect(secondExpiredRes.disposition.kind).toBe("unauthorized");
		expect(secondExpiredRes.response.status).toBe(401);

		const malformedJson = await dispatch(
			registry,
			"graph",
			url,
			{},
			toOwnedBytes(utf8.encode("{not-json")),
			creds,
		);
		expect(malformedJson.disposition.kind).toBe("unauthorized");
		expect(malformedJson.response.status).toBe(401);
	});

	test("pubsub validates RS256 OIDC JWTs via local JWKS fetcher and rejects missing, tampered, wrong-key, wrong-claims, expired, and unsigned tokens", async () => {
		const serviceAccountEmail = "push@hudson-test.iam.gserviceaccount.com";
		const url = "https://hooks.hudson.local/pubsub";
		const fetcher: SourceFetch = async (target) => {
			if (target.href === "https://www.googleapis.com/oauth2/v3/certs") {
				return Response.json(
					{ keys: [pubsubKeys.jwk] },
					{ headers: { "cache-control": "max-age=300" } },
				);
			}
			return new Response("Not found", { status: 404 });
		};
		const registry = makeEventIngressRegistry({ fetcher });
		const creds: readonly VerifiedSource[] = [
			{ secret: new Uint8Array(0), config: { serviceAccountEmail } },
		];
		const body = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					message: {
						messageId: "ps-msg-1",
						publishTime: new Date(NOW_MS).toISOString(),
						data: encodeBase64(utf8.encode(JSON.stringify({ textPayload: "pubsub ok" }))),
					},
					subscription: "projects/hudson-test/subscriptions/events",
				}),
			),
		);

		async function mintToken(overrides?: {
			readonly privateKey?: CryptoKey;
			readonly aud?: string;
			readonly iss?: string;
			readonly email?: string;
			readonly emailVerified?: boolean;
			readonly iat?: number;
			readonly exp?: number;
		}): Promise<string> {
			return await new SignJWT({
				email: overrides?.email ?? serviceAccountEmail,
				email_verified: overrides?.emailVerified ?? true,
			})
				.setProtectedHeader({ alg: "RS256", kid: pubsubKeys.kid })
				.setIssuer(overrides?.iss ?? "https://accounts.google.com")
				.setAudience(overrides?.aud ?? url)
				.setSubject("108234567890")
				.setIssuedAt(overrides?.iat ?? NOW_SEC - 10)
				.setExpirationTime(overrides?.exp ?? NOW_SEC + 300)
				.sign(overrides?.privateKey ?? pubsubKeys.privateKey);
		}

		const validJwt = await mintToken();
		const valid = await dispatch(
			registry,
			"pubsub",
			url,
			{ Authorization: `Bearer ${validJwt}` },
			body,
			creds,
		);
		expect(valid.disposition.kind).toBe("accepted");
		expect(valid.response.status).toBe(204);

		const missingAuth = await dispatch(registry, "pubsub", url, {}, body, creds);
		expect(missingAuth.disposition.kind).toBe("unauthorized");
		expect(missingAuth.response.status).toBe(401);

		const jwtParts = validJwt.split(".");
		const sigBytes = Buffer.from(jwtParts[2] ?? "", "base64url");
		sigBytes[0] = (sigBytes[0] ?? 0) ^ 0xff;
		const tamperedJwt = `${jwtParts[0]}.${jwtParts[1]}.${encodeBase64Url(sigBytes)}`;
		const tamperedRes = await dispatch(
			registry,
			"pubsub",
			url,
			{ Authorization: `Bearer ${tamperedJwt}` },
			body,
			creds,
		);
		expect(tamperedRes.disposition.kind).toBe("unauthorized");
		expect(tamperedRes.response.status).toBe(401);

		const wrongKeyJwt = await mintToken({ privateKey: pubsubWrongKeys.privateKey });
		const wrongKeyRes = await dispatch(
			registry,
			"pubsub",
			url,
			{ Authorization: `Bearer ${wrongKeyJwt}` },
			body,
			creds,
		);
		expect(wrongKeyRes.disposition.kind).toBe("unauthorized");
		expect(wrongKeyRes.response.status).toBe(401);

		const wrongEmailRes = await dispatch(
			registry,
			"pubsub",
			url,
			{ Authorization: `Bearer ${validJwt}` },
			body,
			[
				{
					secret: new Uint8Array(0),
					config: { serviceAccountEmail: "other@hudson-test.iam.gserviceaccount.com" },
				},
			],
		);
		expect(wrongEmailRes.disposition.kind).toBe("unauthorized");
		expect(wrongEmailRes.response.status).toBe(401);

		for (const badJwt of [
			await mintToken({ aud: "https://hooks.hudson.local/other" }),
			await mintToken({ iss: "https://evil.example.com" }),
			await mintToken({ emailVerified: false }),
			await mintToken({ iat: NOW_SEC - 600, exp: NOW_SEC - 60 }),
			await mintToken({ iat: NOW_SEC + 60, exp: NOW_SEC + 600 }),
			`${encodeBase64Url(utf8.encode(JSON.stringify({ alg: "none", kid: pubsubKeys.kid })))}.${jwtParts[1]}.`,
			"not-a-jwt",
		]) {
			const rejected = await dispatch(
				registry,
				"pubsub",
				url,
				{ Authorization: `Bearer ${badJwt}` },
				body,
				creds,
			);
			expect(rejected.disposition.kind).toBe("unauthorized");
			expect(rejected.response.status).toBe(401);
		}

		const malformedBody = await dispatch(
			registry,
			"pubsub",
			url,
			{ Authorization: `Bearer ${validJwt}` },
			toOwnedBytes(utf8.encode("{not-json")),
			creds,
		);
		expect(malformedBody.disposition.kind).toBe("malformed");
		expect(malformedBody.response.status).toBe(400);
	});

	test("sns validates RSA-2048 X.509 signatures for notifications and confirmations and rejects missing, tampered, wrong-key, stale, and spoofed-cert requests", async () => {
		const topicArn = "arn:aws:sns:us-east-1:123456789012:hudson-alerts";
		const url = "https://hooks.hudson.local/sns";
		const confirmToken = hexEncode(randomBytes(16));
		const subscribeUrl = `https://sns.us-east-1.amazonaws.com/?Action=ConfirmSubscription&TopicArn=${encodeURIComponent(topicArn)}&Token=${confirmToken}`;
		const confirmationsFetched: string[] = [];

		const fetcher: SourceFetch = async (target) => {
			if (target.href === snsCert.url) {
				return new Response(snsCert.pem, {
					status: 200,
					headers: { "content-type": "application/x-pem-file", "cache-control": "max-age=300" },
				});
			}
			if (target.href === subscribeUrl) {
				confirmationsFetched.push(target.href);
				return new Response("<ConfirmSubscriptionResponse/>", { status: 200 });
			}
			return new Response("Not found", { status: 404 });
		};

		const registry = makeEventIngressRegistry({ fetcher });
		const creds: readonly VerifiedSource[] = [{ secret: new Uint8Array(0), config: { topicArn } }];

		async function signSns(fields: Record<string, string>, key: CryptoKey): Promise<string> {
			const order =
				fields.Type === "Notification"
					? ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"]
					: ["Message", "MessageId", "SubscribeURL", "Timestamp", "Token", "TopicArn", "Type"];
			let canonical = "";
			for (const name of order) {
				const value = fields[name];
				if (name === "Subject" && value === undefined) continue;
				canonical += `${name}\n${value}\n`;
			}
			const sig = new Uint8Array(
				await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, utf8.encode(canonical)),
			);
			return encodeBase64(sig);
		}

		const notifFields = {
			Type: "Notification",
			MessageId: "sns-msg-1",
			TopicArn: topicArn,
			Subject: "ALARM: HighErrorRate",
			Message: JSON.stringify({
				AlarmName: "HighErrorRate",
				NewStateValue: "ALARM",
				OldStateValue: "OK",
			}),
			Timestamp: new Date(NOW_MS).toISOString(),
		};
		const validNotifSig = await signSns(notifFields, snsCert.privateKey);
		const validNotifBody = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					...notifFields,
					SignatureVersion: "2",
					SigningCertURL: snsCert.url,
					Signature: validNotifSig,
				}),
			),
		);

		const validNotif = await dispatch(registry, "sns", url, {}, validNotifBody, creds);
		expect(validNotif.disposition.kind).toBe("accepted");
		expect(validNotif.response.status).toBe(200);

		const confirmFields = {
			Type: "SubscriptionConfirmation",
			MessageId: "sns-confirm-1",
			TopicArn: topicArn,
			Token: confirmToken,
			SubscribeURL: subscribeUrl,
			Message: "You have chosen to subscribe to the topic.",
			Timestamp: new Date(NOW_MS).toISOString(),
		};
		const validConfirmSig = await signSns(confirmFields, snsCert.privateKey);
		const validConfirmBody = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					...confirmFields,
					SignatureVersion: "2",
					SigningCertURL: snsCert.url,
					Signature: validConfirmSig,
				}),
			),
		);
		const validConfirm = await dispatch(registry, "sns", url, {}, validConfirmBody, creds);
		expect(validConfirm.disposition.kind).toBe("handshake");
		expect(validConfirm.response.status).toBe(200);
		expect(confirmationsFetched).toEqual([subscribeUrl]);

		const missingSig = await dispatch(
			registry,
			"sns",
			url,
			{},
			toOwnedBytes(
				utf8.encode(
					JSON.stringify({
						...notifFields,
						SignatureVersion: "2",
						SigningCertURL: snsCert.url,
					}),
				),
			),
			creds,
		);
		expect(missingSig.disposition.kind).toBe("unauthorized");
		expect(missingSig.response.status).toBe(401);

		const malformedSig = await dispatch(
			registry,
			"sns",
			url,
			{},
			toOwnedBytes(
				utf8.encode(
					JSON.stringify({
						...notifFields,
						SignatureVersion: "2",
						SigningCertURL: snsCert.url,
						Signature: "***not-base64***",
					}),
				),
			),
			creds,
		);
		expect(malformedSig.disposition.kind).toBe("unauthorized");
		expect(malformedSig.response.status).toBe(401);

		const tamperedNotif = flipLastByteInJsonString(validNotifBody, "ALARM: HighErrorRate");
		const tamperedNotifRes = await dispatch(registry, "sns", url, {}, tamperedNotif, creds);
		expect(tamperedNotifRes.disposition.kind).toBe("unauthorized");
		expect(tamperedNotifRes.response.status).toBe(401);

		const wrongKeySig = await signSns(notifFields, snsWrongKey);
		const wrongKeyRes = await dispatch(
			registry,
			"sns",
			url,
			{},
			toOwnedBytes(
				utf8.encode(
					JSON.stringify({
						...notifFields,
						SignatureVersion: "2",
						SigningCertURL: snsCert.url,
						Signature: wrongKeySig,
					}),
				),
			),
			creds,
		);
		expect(wrongKeyRes.disposition.kind).toBe("unauthorized");
		expect(wrongKeyRes.response.status).toBe(401);

		const wrongTopicRes = await dispatch(registry, "sns", url, {}, validNotifBody, [
			{ secret: new Uint8Array(0), config: { topicArn: `${topicArn}-other` } },
		]);
		expect(wrongTopicRes.disposition.kind).toBe("unauthorized");
		expect(wrongTopicRes.response.status).toBe(401);

		for (const staleMs of [NOW_MS - 3_601_000, NOW_MS + 3_601_000]) {
			const staleFields = { ...notifFields, Timestamp: new Date(staleMs).toISOString() };
			const staleSig = await signSns(staleFields, snsCert.privateKey);
			const staleRes = await dispatch(
				registry,
				"sns",
				url,
				{},
				toOwnedBytes(
					utf8.encode(
						JSON.stringify({
							...staleFields,
							SignatureVersion: "2",
							SigningCertURL: snsCert.url,
							Signature: staleSig,
						}),
					),
				),
				creds,
			);
			expect(staleRes.disposition.kind).toBe("unauthorized");
			expect(staleRes.response.status).toBe(401);
		}

		for (const badCertUrl of [
			`https://evil.example.com/SimpleNotificationService-${hexEncode(randomBytes(16))}.pem`,
			"https://sns.us-east-1.amazonaws.com/not-sns-cert.pem",
			`https://sns.us-west-2.amazonaws.com/SimpleNotificationService-${hexEncode(randomBytes(16))}.pem`,
		]) {
			const badCertRes = await dispatch(
				registry,
				"sns",
				url,
				{},
				toOwnedBytes(
					utf8.encode(
						JSON.stringify({
							...notifFields,
							SignatureVersion: "2",
							SigningCertURL: badCertUrl,
							Signature: validNotifSig,
						}),
					),
				),
				creds,
			);
			expect(badCertRes.disposition.kind).toBe("unauthorized");
			expect(badCertRes.response.status).toBe(401);
		}

		const badConfirmSig = await signSns(confirmFields, snsWrongKey);
		const badConfirmRes = await dispatch(
			registry,
			"sns",
			url,
			{},
			toOwnedBytes(
				utf8.encode(
					JSON.stringify({
						...confirmFields,
						SignatureVersion: "2",
						SigningCertURL: snsCert.url,
						Signature: badConfirmSig,
					}),
				),
			),
			creds,
		);
		expect(badConfirmRes.disposition.kind).toBe("unauthorized");
		expect(badConfirmRes.response.status).toBe(401);
		expect(confirmationsFetched).toEqual([subscribeUrl]);

		let cert302Seen = false;
		const redirectCertRegistry = makeEventIngressRegistry({
			fetcher: async (target) => {
				cert302Seen = true;
				return new Response(null, {
					status: 302,
					headers: { location: target.href },
				});
			},
		});
		const httpCertRes = await dispatch(
			redirectCertRegistry,
			"sns",
			url,
			{},
			toOwnedBytes(
				utf8.encode(
					JSON.stringify({
						...notifFields,
						SignatureVersion: "2",
						SigningCertURL: snsCert.url.replace("https://", "http://"),
						Signature: validNotifSig,
					}),
				),
			),
			creds,
		);
		expect(httpCertRes.disposition.kind).toBe("unauthorized");
		expect(httpCertRes.response.status).toBe(401);
		expect(cert302Seen).toBe(false);

		const redirectCertRes = await dispatch(
			redirectCertRegistry,
			"sns",
			url,
			{},
			validNotifBody,
			creds,
		);
		expect(cert302Seen).toBe(true);
		expect(redirectCertRes.disposition.kind).toBe("transient_failure");
		expect(redirectCertRes.response.status).toBe(503);

		const httpSubscribeFields = {
			...confirmFields,
			SubscribeURL: subscribeUrl.replace("https://", "http://"),
		};
		const httpSubscribeSig = await signSns(httpSubscribeFields, snsCert.privateKey);
		const httpSubscribeRes = await dispatch(
			registry,
			"sns",
			url,
			{},
			toOwnedBytes(
				utf8.encode(
					JSON.stringify({
						...httpSubscribeFields,
						SignatureVersion: "2",
						SigningCertURL: snsCert.url,
						Signature: httpSubscribeSig,
					}),
				),
			),
			creds,
		);
		expect(httpSubscribeRes.disposition.kind).toBe("unauthorized");
		expect(httpSubscribeRes.response.status).toBe(401);

		const redirectSubscribeRegistry = makeEventIngressRegistry({
			fetcher: async (target) => {
				if (target.href === snsCert.url) {
					return new Response(snsCert.pem, {
						status: 200,
						headers: { "content-type": "application/x-pem-file", "cache-control": "max-age=300" },
					});
				}
				return new Response(null, {
					status: 302,
					headers: { location: "https://evil.example/redirected" },
				});
			},
		});
		const redirectSubscribeRes = await dispatch(
			redirectSubscribeRegistry,
			"sns",
			url,
			{},
			validConfirmBody,
			creds,
		);
		expect(redirectSubscribeRes.disposition.kind).toBe("transient_failure");
		expect(redirectSubscribeRes.response.status).toBe(503);
	});
});

describe("Webhook ingress signature verification across remaining 5 event sources (github, token, mcp_events, otlp, email)", () => {
	async function dispatch(
		registry: ReturnType<typeof makeEventIngressRegistry>,
		provider: string,
		url: string,
		headers: Record<string, string>,
		body: Uint8Array<ArrayBuffer>,
		credentials: readonly VerifiedSource[],
		receivedAt = NOW_MS,
		extra?: { readonly verifiedUrlToken?: boolean },
	) {
		const request = ingressRequest(new Request(url, { method: "POST", headers }), body, receivedAt);
		const disposition = await Effect.runPromise(
			registry.handleRequest({
				provider,
				request,
				credentials,
				context: draftContext,
				...(extra?.verifiedUrlToken !== undefined
					? { verifiedUrlToken: extra.verifiedUrlToken }
					: {}),
			}),
		);
		return { disposition, response: intakeDispositionResponse(disposition) };
	}

	test("github rejects missing, tampered, wrong-key, malformed, and malformed-JSON signatures while accepting valid webhooks and pings", async () => {
		const registry = makeEventIngressRegistry();
		const secret = toOwnedBytes(utf8.encode(`gh-secret-${hexEncode(randomBytes(16))}`));
		const wrongSecret = toOwnedBytes(utf8.encode(`gh-wrong-${hexEncode(randomBytes(16))}`));
		const url = "https://hooks.hudson.local/github";
		const body = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					action: "opened",
					issue: {
						number: 12,
						title: "Fix auth race",
						html_url: "https://github.com/o/r/issues/12",
					},
					repository: { full_name: "o/r" },
					sender: { login: "alice" },
				}),
			),
		);
		const validHex = await hmacDigestHex("SHA-256", secret, body);
		const validSig = `sha256=${validHex}`;
		const baseHeaders = {
			"X-GitHub-Event": "issues",
			"X-GitHub-Delivery": "gh-deliv-1",
		};
		const creds: readonly VerifiedSource[] = [{ secret, config: {} }];

		const valid = await dispatch(
			registry,
			"github",
			url,
			{ ...baseHeaders, "X-Hub-Signature-256": validSig },
			body,
			creds,
		);
		expect(valid.disposition.kind).toBe("accepted");
		expect(valid.response.status).toBe(202);

		const pingBody = toOwnedBytes(
			utf8.encode(JSON.stringify({ zen: "Keep it logically awesome." })),
		);
		const pingSig = `sha256=${await hmacDigestHex("SHA-256", secret, pingBody)}`;
		const pingOk = await dispatch(
			registry,
			"github",
			url,
			{
				"X-GitHub-Event": "ping",
				"X-GitHub-Delivery": "gh-ping-1",
				"X-Hub-Signature-256": pingSig,
			},
			pingBody,
			creds,
		);
		expect(pingOk.disposition.kind).toBe("handshake");
		expect(pingOk.response.status).toBe(202);

		const missing = await dispatch(registry, "github", url, baseHeaders, body, creds);
		expect(missing.disposition.kind).toBe("unauthorized");
		expect(missing.response.status).toBe(401);

		const wrongKey = await dispatch(
			registry,
			"github",
			url,
			{ ...baseHeaders, "X-Hub-Signature-256": validSig },
			body,
			[{ secret: wrongSecret, config: {} }],
		);
		expect(wrongKey.disposition.kind).toBe("unauthorized");
		expect(wrongKey.response.status).toBe(401);

		const tamperedSig = `${validSig.slice(0, -1)}${validSig.endsWith("0") ? "1" : "0"}`;
		const tampered = await dispatch(
			registry,
			"github",
			url,
			{ ...baseHeaders, "X-Hub-Signature-256": tamperedSig },
			body,
			creds,
		);
		expect(tampered.disposition.kind).toBe("unauthorized");
		expect(tampered.response.status).toBe(401);

		const tamperedBody = flipLastByteInJsonString(body, "Fix auth race");
		const tamperedBodyRes = await dispatch(
			registry,
			"github",
			url,
			{ ...baseHeaders, "X-Hub-Signature-256": validSig },
			tamperedBody,
			creds,
		);
		expect(tamperedBodyRes.disposition.kind).toBe("unauthorized");
		expect(tamperedBodyRes.response.status).toBe(401);

		for (const badSig of ["", validHex, "sha256=not-hex!", "sha256=deadbeef", "sha1=0000"]) {
			const malformed = await dispatch(
				registry,
				"github",
				url,
				{ ...baseHeaders, "X-Hub-Signature-256": badSig },
				body,
				creds,
			);
			expect(malformed.disposition.kind).toBe("unauthorized");
			expect(malformed.response.status).toBe(401);
		}

		const badJson = toOwnedBytes(utf8.encode("{not-json"));
		const badJsonSig = `sha256=${await hmacDigestHex("SHA-256", secret, badJson)}`;
		const badJsonRes = await dispatch(
			registry,
			"github",
			url,
			{ ...baseHeaders, "X-Hub-Signature-256": badJsonSig },
			badJson,
			creds,
		);
		expect(badJsonRes.disposition.kind).toBe("malformed");
		expect(badJsonRes.response.status).toBe(400);
	});

	test("token accepts verified URL tokens and rejects missing, unverified, wrong-token, and malformed payloads", async () => {
		const registry = makeEventIngressRegistry();
		const url = "https://hooks.hudson.local/token";
		const body = toOwnedBytes(utf8.encode(JSON.stringify({ id: "tok-ev-1", status: "ok" })));
		const secret = toOwnedBytes(utf8.encode(`tok-secret-${hexEncode(randomBytes(12))}`));

		const verifiedCreds: readonly VerifiedSource[] = [
			{ secret, config: {}, verifiedUrlToken: true },
		];
		const valid = await dispatch(registry, "token", url, {}, body, verifiedCreds);
		expect(valid.disposition.kind).toBe("accepted");
		expect(valid.response.status).toBe(202);

		const unverifiedCreds: readonly VerifiedSource[] = [
			{ secret, config: {}, verifiedUrlToken: false },
		];
		const rejectedUnverified = await dispatch(registry, "token", url, {}, body, unverifiedCreds);
		expect(rejectedUnverified.disposition.kind).toBe("unauthorized");
		expect(rejectedUnverified.response.status).toBe(401);

		const omittedFlagCreds: readonly VerifiedSource[] = [{ secret, config: {} }];
		const rejectedOmitted = await dispatch(registry, "token", url, {}, body, omittedFlagCreds);
		expect(rejectedOmitted.disposition.kind).toBe("unauthorized");
		expect(rejectedOmitted.response.status).toBe(401);

		const emptyCreds = await dispatch(registry, "token", url, {}, body, []);
		expect(emptyCreds.disposition.kind).toBe("unauthorized");
		expect(emptyCreds.response.status).toBe(401);

		const badJson = await dispatch(
			registry,
			"token",
			url,
			{},
			toOwnedBytes(utf8.encode("{not-json")),
			verifiedCreds,
		);
		expect(badJson.disposition.kind).toBe("malformed");
		expect(badJson.response.status).toBe(400);
	});

	test("mcp_events rejects missing, wrong-subscription, tampered, wrong-key, stale, and malformed signatures", async () => {
		const registry = makeEventIngressRegistry();
		const rawKey = randomBytes(32);
		const wrongKey = randomBytes(32);
		const whsecSecret = toOwnedBytes(utf8.encode(`whsec_${encodeBase64(rawKey)}`));
		const wrongWhsecSecret = toOwnedBytes(utf8.encode(`whsec_${encodeBase64(wrongKey)}`));
		const subscriptionId = "sub_mcp_e2e_1";
		const url = "https://hooks.hudson.local/mcp";
		const msgId = "msg_mcp_1";
		const ts = String(NOW_SEC);
		const body = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					type: "resource.updated",
					eventId: msgId,
					name: "orders",
					data: { uri: "mcp://erp/orders/1" },
				}),
			),
		);
		const signMcp = async (keyBytes: Uint8Array, id: string, stamp: string, payload: Uint8Array) =>
			`v1,${await hmacDigestBase64("SHA-256", keyBytes, concatBytes([utf8.encode(`${id}.${stamp}.`), payload]))}`;

		const validSig = await signMcp(rawKey, msgId, ts, body);
		const validHeaders = {
			"x-mcp-subscription-id": subscriptionId,
			"webhook-id": msgId,
			"webhook-timestamp": ts,
			"webhook-signature": validSig,
		};
		const creds: readonly VerifiedSource[] = [
			{ secret: whsecSecret, config: { subscriptionId, server: "erp" } },
		];

		const valid = await dispatch(registry, "mcp_events", url, validHeaders, body, creds);
		expect(valid.disposition.kind).toBe("accepted");
		expect(valid.response.status).toBe(200);

		const missingSig = await dispatch(
			registry,
			"mcp_events",
			url,
			{ "x-mcp-subscription-id": subscriptionId, "webhook-id": msgId, "webhook-timestamp": ts },
			body,
			creds,
		);
		expect(missingSig.disposition.kind).toBe("unauthorized");
		expect(missingSig.response.status).toBe(401);

		const wrongSub = await dispatch(
			registry,
			"mcp_events",
			url,
			{ ...validHeaders, "x-mcp-subscription-id": "sub_other" },
			body,
			creds,
		);
		expect(wrongSub.disposition.kind).toBe("unauthorized");
		expect(wrongSub.response.status).toBe(401);

		const wrongKeyRes = await dispatch(registry, "mcp_events", url, validHeaders, body, [
			{ secret: wrongWhsecSecret, config: { subscriptionId, server: "erp" } },
		]);
		expect(wrongKeyRes.disposition.kind).toBe("unauthorized");
		expect(wrongKeyRes.response.status).toBe(401);

		const tamperedBody = flipLastByteInJsonString(body, "resource.updated");
		const tamperedRes = await dispatch(
			registry,
			"mcp_events",
			url,
			validHeaders,
			tamperedBody,
			creds,
		);
		expect(tamperedRes.disposition.kind).toBe("unauthorized");
		expect(tamperedRes.response.status).toBe(401);

		const mismatchedEventIdBody = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					type: "resource.updated",
					eventId: "msg_different",
					name: "orders",
					data: { uri: "mcp://erp/orders/1" },
				}),
			),
		);
		const mismatchedEventIdSig = await signMcp(rawKey, msgId, ts, mismatchedEventIdBody);
		const mismatchedEventIdRes = await dispatch(
			registry,
			"mcp_events",
			url,
			{ ...validHeaders, "webhook-signature": mismatchedEventIdSig },
			mismatchedEventIdBody,
			creds,
		);
		expect(mismatchedEventIdRes.disposition.kind).toBe("unauthorized");
		expect(mismatchedEventIdRes.response.status).toBe(401);

		for (const badSig of ["", "v1,***", "v2,AAAA", "deadbeef"]) {
			const malformed = await dispatch(
				registry,
				"mcp_events",
				url,
				{ ...validHeaders, "webhook-signature": badSig },
				body,
				creds,
			);
			expect(malformed.disposition.kind).toBe("unauthorized");
			expect(malformed.response.status).toBe(401);
		}

		for (const staleTs of [String(NOW_SEC - 301), String(NOW_SEC + 301), "bad-ts"]) {
			const staleSig = await signMcp(rawKey, msgId, staleTs, body);
			const staleRes = await dispatch(
				registry,
				"mcp_events",
				url,
				{ ...validHeaders, "webhook-timestamp": staleTs, "webhook-signature": staleSig },
				body,
				creds,
			);
			expect(staleRes.disposition.kind).toBe("unauthorized");
			expect(staleRes.response.status).toBe(401);
		}

		const badJson = toOwnedBytes(utf8.encode("{not-json"));
		const badJsonSig = await signMcp(rawKey, msgId, ts, badJson);
		const badJsonRes = await dispatch(
			registry,
			"mcp_events",
			url,
			{ ...validHeaders, "webhook-signature": badJsonSig },
			badJson,
			creds,
		);
		expect(badJsonRes.disposition.kind).toBe("unauthorized");
		expect(badJsonRes.response.status).toBe(401);
	});

	test("otlp rejects missing, non-Bearer, wrong-token, and malformed authorization headers while accepting valid Bearer tokens", async () => {
		const registry = makeEventIngressRegistry();
		const token = `otlp-secret-${hexEncode(randomBytes(16))}`;
		const secret = toOwnedBytes(utf8.encode(token));
		const wrongSecret = toOwnedBytes(utf8.encode(`otlp-wrong-${hexEncode(randomBytes(16))}`));
		const url = "https://hooks.hudson.local/otlp/v1/logs";
		const body = toOwnedBytes(
			utf8.encode(
				JSON.stringify({
					resourceLogs: [
						{
							resource: {
								attributes: [{ key: "service.name", value: { stringValue: "checkout" } }],
							},
							scopeLogs: [
								{
									logRecords: [
										{
											timeUnixNano: "1764547200000000000",
											severityNumber: 17,
											body: { stringValue: "Database timeout" },
										},
									],
								},
							],
						},
					],
				}),
			),
		);
		const creds: readonly VerifiedSource[] = [{ secret, config: {} }];

		const valid = await dispatch(
			registry,
			"otlp",
			url,
			{ Authorization: `Bearer ${token}`, "content-type": "application/json" },
			body,
			creds,
		);
		expect(valid.disposition.kind).toBe("accepted");
		expect(valid.response.status).toBe(200);

		const missing = await dispatch(
			registry,
			"otlp",
			url,
			{ "content-type": "application/json" },
			body,
			creds,
		);
		expect(missing.disposition.kind).toBe("unauthorized");
		expect(missing.response.status).toBe(401);

		const wrongKey = await dispatch(
			registry,
			"otlp",
			url,
			{ Authorization: `Bearer ${token}`, "content-type": "application/json" },
			body,
			[{ secret: wrongSecret, config: {} }],
		);
		expect(wrongKey.disposition.kind).toBe("unauthorized");
		expect(wrongKey.response.status).toBe(401);

		const tampered = await dispatch(
			registry,
			"otlp",
			url,
			{
				Authorization: `Bearer ${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`,
				"content-type": "application/json",
			},
			body,
			creds,
		);
		expect(tampered.disposition.kind).toBe("unauthorized");
		expect(tampered.response.status).toBe(401);

		for (const badAuth of ["", "Bearer", "Bearer ", `Basic ${token}`, `Bearer ${token},extra`]) {
			const malformed = await dispatch(
				registry,
				"otlp",
				url,
				{ Authorization: badAuth, "content-type": "application/json" },
				body,
				creds,
			);
			expect(malformed.disposition.kind).toBe("unauthorized");
			expect(malformed.response.status).toBe(401);
		}

		const badJson = await dispatch(
			registry,
			"otlp",
			url,
			{ Authorization: `Bearer ${token}`, "content-type": "application/json" },
			toOwnedBytes(utf8.encode("{not-json")),
			creds,
		);
		expect(badJson.disposition.kind).toBe("malformed");
		expect(badJson.response.status).toBe(400);
	});

	test("email accepts verified Email Routing receipts and rejects requests lacking a verified routing receipt", async () => {
		const registry = makeEventIngressRegistry();
		const rawMime = toOwnedBytes(
			utf8.encode(
				[
					"From: alerts@example.com",
					"To: inbox@hudson.test",
					"Subject: Nightly Alert",
					"Message-ID: <nightly-1@example.com>",
					"Content-Type: text/plain; charset=utf-8",
					"",
					"All systems nominal.",
				].join("\r\n"),
			),
		);
		const headers = new Headers({
			"Authentication-Results": "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass",
		});
		const verifiedReq = emailRoutingRequest(
			{ from: "alerts@example.com", to: "inbox@hudson.test", headers },
			rawMime,
			NOW_MS,
		);
		const accepted = await Effect.runPromise(
			registry.handleRequest({
				provider: "email",
				request: verifiedReq,
				credentials: [{ secret: new Uint8Array(0), config: {} }],
				context: draftContext,
			}),
		);
		expect(accepted.kind).toBe("accepted");
		expect(intakeDispositionResponse(accepted).status).toBe(202);

		const unverifiedReq = ingressRequest(
			new Request("https://hudson.invalid/email", { method: "POST" }),
			rawMime,
			NOW_MS,
		);
		const rejected = await Effect.runPromise(
			registry.handleRequest({
				provider: "email",
				request: unverifiedReq,
				credentials: [{ secret: new Uint8Array(0), config: {} }],
				context: draftContext,
			}),
		);
		expect(rejected.kind).toBe("unauthorized");
		expect(intakeDispositionResponse(rejected).status).toBe(401);
	});
});

import {
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	sign as nodeSign,
	verify as nodeVerify,
} from "node:crypto";
import { closeSync, constants, lstatSync, readFileSync } from "node:fs";
import { signedBytes } from "@hudson/protocol/canonical";
import {
	base32Encode,
	base64UrlDecode,
	base64UrlEncode,
	type P256PublicJwk,
	p256Keygen,
	p256PublicKeyFromPrivate,
	p256PublicKeyToJwk,
	p256Sign,
	p256Verify,
	randomBytes,
	x25519Keygen,
	x25519PublicKeyFromPrivate,
} from "@hudson/protocol/crypto";
import { HostId, PrincipalId } from "@hudson/protocol/ids";
import { hostIdFromSigningKey, jwkThumbprint } from "@hudson/protocol/trust";
import { atomicPublishSync, openPrivateFileSync, readProcessIdentitySync } from "@hudson/store/fs";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HostStoreError } from "./errors.ts";
import type { HostLayout } from "./layout.ts";

const P256PublicJwkSchema = Schema.Struct({
	kty: Schema.Literal("EC"),
	crv: Schema.Literal("P-256"),
	x: Schema.String,
	y: Schema.String,
});

const StoredHostIdentitySchema = Schema.Struct({
	schemaVersion: Schema.Literal(1),
	hostId: HostId,
	principalId: PrincipalId,
	signingPrivateKeyB64: Schema.String,
	signingPublicJwk: P256PublicJwkSchema,
	commerceSigningPrivateKeyB64: Schema.optionalKey(Schema.String),
	commerceSigningPublicJwk: Schema.optionalKey(P256PublicJwkSchema),
	kxPrivateKeyB64: Schema.String,
	kxPublicJwk: P256PublicJwkSchema,
	ed25519PrivateKeyPem: Schema.String,
	ed25519PublicKeyPem: Schema.String,
	x25519PrivateKeyB64: Schema.String,
	x25519PublicKeyB64: Schema.String,
	createdAtMs: Schema.Int,
});

type StoredHostIdentity = typeof StoredHostIdentitySchema.Type;
const decodeStoredIdentity = Schema.decodeUnknownSync(StoredHostIdentitySchema);

export interface HostIdentityRecord {
	readonly hostId: HostId;
	readonly principalId: PrincipalId;
	readonly signingPublicJwk: P256PublicJwk;
	readonly signingPublicKey: Uint8Array<ArrayBuffer>;
	readonly signingPrivateKey: Uint8Array<ArrayBuffer>;
	readonly signingKeyThumbprint: string;
	readonly commerceSigningPublicJwk: P256PublicJwk;
	readonly commerceSigningPublicKey: Uint8Array<ArrayBuffer>;
	readonly commerceSigningKeyThumbprint: string;
	readonly kxPublicJwk: P256PublicJwk;
	readonly kxPublicKey: Uint8Array<ArrayBuffer>;
	readonly kxPrivateKey: Uint8Array<ArrayBuffer>;
	readonly ed25519PublicKeyPem: string;
	readonly ed25519PrivateKeyPem: string;
	readonly x25519PublicKey: Uint8Array<ArrayBuffer>;
	readonly x25519PrivateKey: Uint8Array<ArrayBuffer>;
	readonly x25519PublicKeyB64: string;
	readonly bootId: string;
	readonly processStart: string;
	readonly pid: number;
	readonly sspEpoch: string;
	readonly createdAtMs: number;
	readonly sign: (domain: string, value: unknown) => Uint8Array<ArrayBuffer>;
	readonly verify: (domain: string, value: unknown, signature: Uint8Array) => boolean;
	readonly signEs256: (message: Uint8Array) => Uint8Array<ArrayBuffer>;
	readonly verifyEs256: (message: Uint8Array, signature: Uint8Array) => boolean;
	readonly signCommerceEs256: (message: Uint8Array) => Uint8Array<ArrayBuffer>;
	readonly verifyCommerceEs256: (message: Uint8Array, signature: Uint8Array) => boolean;
}

export function generateSspEpochToken(): string {
	return base64UrlEncode(randomBytes(16));
}

export function deriveHostIdFromSigningJwk(signingPublicJwk: P256PublicJwk): HostId {
	return Schema.decodeSync(HostId)(hostIdFromSigningKey(signingPublicJwk));
}

export function derivePrincipalIdFromJwk(signingPublicJwk: P256PublicJwk): PrincipalId {
	const thumbprintBytes = base64UrlDecode(jwkThumbprint(signingPublicJwk));
	const raw = `p_${base32Encode(thumbprintBytes).slice(0, 20)}`;
	return Schema.decodeSync(PrincipalId)(raw);
}

export function signHostPayload(
	ed25519PrivateKeyPem: string,
	domain: string,
	value: unknown,
): Uint8Array<ArrayBuffer> {
	const bytes = signedBytes(domain, value);
	const key = createPrivateKey(ed25519PrivateKeyPem);
	const sig = nodeSign(null, bytes, key);
	const out = new Uint8Array(sig.byteLength);
	out.set(sig);
	return out;
}

export function verifyHostPayload(
	ed25519PublicKeyPem: string,
	domain: string,
	value: unknown,
	signature: Uint8Array,
): boolean {
	try {
		const bytes = signedBytes(domain, value);
		const key = createPublicKey(ed25519PublicKeyPem);
		return nodeVerify(null, bytes, key, signature);
	} catch {
		return false;
	}
}

const readStoredIdentitySync = (layout: HostLayout): StoredHostIdentity | undefined => {
	if (lstatSync(layout.identityJson, { throwIfNoEntry: false }) === undefined) return undefined;
	const fd = openPrivateFileSync(layout.identityJson, constants.O_RDONLY, layout.home);
	try {
		return decodeStoredIdentity(JSON.parse(readFileSync(fd, "utf8")) as unknown);
	} finally {
		closeSync(fd);
	}
};

interface HostIdentitySummary {
	readonly hostId: HostId;
	readonly principalId: PrincipalId;
	readonly signingKeyThumbprint: string;
	readonly createdAtMs: number;
}

export function readHostIdentity(
	layout: HostLayout,
): Effect.Effect<HostIdentitySummary | undefined, HostStoreError> {
	return Effect.try({
		try: () => {
			const stored = readStoredIdentitySync(layout);
			if (stored === undefined) return undefined;
			const signingPublicJwk = p256PublicKeyToJwk(
				p256PublicKeyFromPrivate(base64UrlDecode(stored.signingPrivateKeyB64), false),
			);
			if (stored.hostId !== deriveHostIdFromSigningJwk(signingPublicJwk))
				throw new Error("its host id does not match its signing key");
			if (stored.principalId !== derivePrincipalIdFromJwk(signingPublicJwk))
				throw new Error("its principal id does not match its signing key");
			if (
				stored.signingPublicJwk.x !== signingPublicJwk.x ||
				stored.signingPublicJwk.y !== signingPublicJwk.y
			)
				throw new Error("its public signing key does not match its private signing key");
			if (
				stored.commerceSigningPrivateKeyB64 !== undefined &&
				stored.commerceSigningPublicJwk !== undefined
			) {
				const commerceJwk = p256PublicKeyToJwk(
					p256PublicKeyFromPrivate(base64UrlDecode(stored.commerceSigningPrivateKeyB64), false),
				);
				if (
					commerceJwk.x !== stored.commerceSigningPublicJwk.x ||
					commerceJwk.y !== stored.commerceSigningPublicJwk.y
				)
					throw new Error("its commerce signing key pair does not match");
			}
			return {
				hostId: stored.hostId,
				principalId: stored.principalId,
				signingKeyThumbprint: jwkThumbprint(signingPublicJwk),
				createdAtMs: stored.createdAtMs,
			};
		},
		catch: (error) =>
			new HostStoreError({
				code: "io",
				message: `The host identity file cannot be used: ${error instanceof Error ? error.message : String(error)}`,
				cause: error,
			}),
	});
}

export function loadOrCreateHostIdentity(
	layout: HostLayout,
): Effect.Effect<HostIdentityRecord, HostStoreError> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		return yield* Effect.try({
			try: () => {
				let stored = readStoredIdentitySync(layout);

				if (stored === undefined) {
					const signingPair = p256Keygen();
					let commercePair = p256Keygen();
					while (jwkThumbprint(commercePair.jwk) === jwkThumbprint(signingPair.jwk)) {
						commercePair = p256Keygen();
					}
					const kxPair = p256Keygen();
					const { publicKey, privateKey } = generateKeyPairSync("ed25519");
					const ed25519PublicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
					const ed25519PrivateKeyPem = privateKey
						.export({ type: "pkcs8", format: "pem" })
						.toString();
					const xPair = x25519Keygen();
					const hostId = deriveHostIdFromSigningJwk(signingPair.jwk);
					const principalId = derivePrincipalIdFromJwk(signingPair.jwk);
					stored = {
						schemaVersion: 1,
						hostId,
						principalId,
						signingPrivateKeyB64: base64UrlEncode(signingPair.privateKey),
						signingPublicJwk: signingPair.jwk,
						commerceSigningPrivateKeyB64: base64UrlEncode(commercePair.privateKey),
						commerceSigningPublicJwk: commercePair.jwk,
						kxPrivateKeyB64: base64UrlEncode(kxPair.privateKey),
						kxPublicJwk: kxPair.jwk,
						ed25519PrivateKeyPem,
						ed25519PublicKeyPem,
						x25519PrivateKeyB64: base64UrlEncode(xPair.privateKey),
						x25519PublicKeyB64: base64UrlEncode(xPair.publicKey),
						createdAtMs: nowMs,
					};
					// invariant(host/identity): persist private P-256 signing/KX + Ed25519/X25519 host identity atomically at mode 0600 before publishing hostId
					atomicPublishSync(
						layout.identityJson,
						`${JSON.stringify(stored, null, 2)}\n`,
						layout.home,
					);
				}

				const signingPriv = base64UrlDecode(stored.signingPrivateKeyB64);
				const signingPub = p256PublicKeyFromPrivate(signingPriv, false);
				const signingPublicJwk = p256PublicKeyToJwk(signingPub);
				const derivedHostId = deriveHostIdFromSigningJwk(signingPublicJwk);
				if (stored.hostId !== derivedHostId) {
					throw new Error(
						`Persisted hostId ${stored.hostId} does not match P-256 signing key derivation ${derivedHostId}`,
					);
				}
				const signingKeyThumbprint = jwkThumbprint(signingPublicJwk);

				let commerceSigningPrivateKeyB64 = stored.commerceSigningPrivateKeyB64;
				let persistedCommerceJwk = stored.commerceSigningPublicJwk;
				if (commerceSigningPrivateKeyB64 === undefined || persistedCommerceJwk === undefined) {
					let commercePair = p256Keygen();
					while (jwkThumbprint(commercePair.jwk) === signingKeyThumbprint) {
						commercePair = p256Keygen();
					}
					commerceSigningPrivateKeyB64 = base64UrlEncode(commercePair.privateKey);
					persistedCommerceJwk = commercePair.jwk;
					stored = {
						...stored,
						commerceSigningPrivateKeyB64,
						commerceSigningPublicJwk: persistedCommerceJwk,
					};
					// invariant(SEC-CORE-01): lazily mint and atomically persist dedicated 0600 commerce P-256 keypair without altering primary host identity keys
					atomicPublishSync(
						layout.identityJson,
						`${JSON.stringify(stored, null, 2)}\n`,
						layout.home,
					);
				}

				const commerceSigningPriv = base64UrlDecode(commerceSigningPrivateKeyB64);
				const commerceSigningPub = p256PublicKeyFromPrivate(commerceSigningPriv, false);
				const commerceSigningPublicJwk = p256PublicKeyToJwk(commerceSigningPub);
				if (
					commerceSigningPublicJwk.x !== persistedCommerceJwk.x ||
					commerceSigningPublicJwk.y !== persistedCommerceJwk.y
				) {
					throw new Error(
						"Persisted commerceSigningPublicJwk does not match commerceSigningPrivateKeyB64",
					);
				}
				const commerceSigningKeyThumbprint = jwkThumbprint(commerceSigningPublicJwk);
				if (commerceSigningKeyThumbprint === signingKeyThumbprint) {
					throw new Error(
						"Commerce signing key thumbprint must differ from host primary signing key thumbprint",
					);
				}

				const kxPriv = base64UrlDecode(stored.kxPrivateKeyB64);
				const kxPub = p256PublicKeyFromPrivate(kxPriv, false);
				const kxPublicJwk = p256PublicKeyToJwk(kxPub);
				const xPriv = base64UrlDecode(stored.x25519PrivateKeyB64);
				const xPub = x25519PublicKeyFromPrivate(xPriv);
				const proc = readProcessIdentitySync();
				const edPriv = stored.ed25519PrivateKeyPem;
				const edPub = stored.ed25519PublicKeyPem;

				return {
					hostId: stored.hostId,
					principalId: stored.principalId,
					signingPublicJwk,
					signingPublicKey: signingPub,
					signingPrivateKey: signingPriv,
					signingKeyThumbprint,
					commerceSigningPublicJwk,
					commerceSigningPublicKey: commerceSigningPub,
					commerceSigningKeyThumbprint,
					kxPublicJwk,
					kxPublicKey: kxPub,
					kxPrivateKey: kxPriv,
					ed25519PublicKeyPem: edPub,
					ed25519PrivateKeyPem: edPriv,
					x25519PublicKey: xPub,
					x25519PrivateKey: xPriv,
					x25519PublicKeyB64: base64UrlEncode(xPub),
					bootId: proc.bootId,
					processStart: proc.processStart,
					pid: proc.pid,
					sspEpoch: generateSspEpochToken(),
					createdAtMs: stored.createdAtMs,
					sign: (domain: string, value: unknown) => signHostPayload(edPriv, domain, value),
					verify: (domain: string, value: unknown, signature: Uint8Array) =>
						verifyHostPayload(edPub, domain, value, signature),
					signEs256: (message: Uint8Array) => p256Sign(signingPriv, message, "raw"),
					verifyEs256: (message: Uint8Array, signature: Uint8Array) =>
						p256Verify(signingPublicJwk, message, signature, "raw"),
					signCommerceEs256: (message: Uint8Array) => p256Sign(commerceSigningPriv, message, "raw"),
					verifyCommerceEs256: (message: Uint8Array, signature: Uint8Array) =>
						p256Verify(commerceSigningPublicJwk, message, signature, "raw"),
				};
			},
			catch: (error) =>
				new HostStoreError({
					code: "io",
					message: `Failed to load or initialize host identity: ${error instanceof Error ? error.message : String(error)}`,
					cause: error,
				}),
		});
	});
}

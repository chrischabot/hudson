import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { canonicalBytes } from "./canonical.ts";
import {
	base32Encode,
	base64UrlDecode,
	base64UrlEncode,
	type CryptoBytes,
	concatBytes,
	constantTimeEqual,
	isCanonicalLowS,
	normalizeLowS,
	type P256PublicJwk,
	p256JwkToPublicKey,
	p256Sign,
	p256Verify,
	sha256,
	signatureFromDer,
	signatureToDer,
	toOwnedBytes,
} from "./crypto.ts";

export const MEMBERSHIP_WAITING_PERIOD_SECONDS = 24 * 60 * 60;
const MEMBERSHIP_BROWSER_MAX_LIFETIME_SECONDS = 30 * 24 * 60 * 60;

type MembershipErrorCode =
	| "invalid_entry"
	| "invalid_genesis"
	| "invalid_chain_link"
	| "invalid_signature"
	| "unauthorized_signer"
	| "last_admin_protected"
	| "duplicate_principal"
	| "duplicate_key"
	| "principal_not_found"
	| "invalid_rotation"
	| "invalid_expiry"
	| "invalid_observation_time"
	| "passkey_error"
	| "fork_detected";

export class MembershipError extends Data.TaggedError("MembershipError")<{
	readonly code: MembershipErrorCode;
	readonly seq: number;
	readonly message: string;
}> {}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const Base64UrlPattern = /^[A-Za-z0-9_-]+$/u;
const Base64UrlDigestPattern = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;
const Base64UrlEs256Pattern = /^[A-Za-z0-9_-]{85}[AQgw]$/u;

const NonEmptyString = Schema.String.check(Schema.isMinLength(1));
const NonNegativeInt = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));
const Base64UrlString = Schema.String.check(
	Schema.isMinLength(1),
	Schema.isPattern(Base64UrlPattern),
);
const Base64UrlDigest = Schema.String.check(Schema.isPattern(Base64UrlDigestPattern));
const Base64UrlEs256 = Schema.String.check(Schema.isPattern(Base64UrlEs256Pattern));

export const P256PublicJwkSchema = Schema.Struct({
	kty: Schema.Literal("EC"),
	crv: Schema.Literal("P-256"),
	x: Base64UrlDigest,
	y: Base64UrlDigest,
});

const WebAuthnAssertionSchema = Schema.Struct({
	id: Base64UrlString,
	rawId: Base64UrlString,
	type: Schema.Literal("public-key"),
	response: Schema.Struct({
		clientDataJSON: Base64UrlString,
		authenticatorData: Base64UrlString,
		signature: Base64UrlString,
	}),
});
export type WebAuthnAssertion = Schema.Schema.Type<typeof WebAuthnAssertionSchema>;

const WebAuthnAssertionInputSchema = Schema.StructWithRest(
	Schema.Struct({
		id: Base64UrlString,
		rawId: Base64UrlString,
		type: Schema.Literal("public-key"),
		response: Schema.StructWithRest(
			Schema.Struct({
				clientDataJSON: Base64UrlString,
				authenticatorData: Base64UrlString,
				signature: Base64UrlString,
			}),
			[Schema.Record(Schema.String, Schema.Unknown)],
		),
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);

const ALLOWED_ASSERTION_KEYS = new Set(["id", "rawId", "type", "response"]);
const ALLOWED_ASSERTION_RESPONSE_KEYS = new Set([
	"clientDataJSON",
	"authenticatorData",
	"signature",
]);

const WebAuthnClientDataSchema = Schema.StructWithRest(
	Schema.Struct({
		type: Schema.Literal("webauthn.get"),
		origin: NonEmptyString,
		challenge: NonEmptyString,
		crossOrigin: Schema.optionalKey(Schema.Literal(false)),
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);

const MembershipPrincipalKindSchema = Schema.Literals([
	"device",
	"browser",
	"host",
	"sandbox",
	"container",
]);

const MembershipRoleSchema = Schema.Literals(["admin", "member", "host"]);

export const MembershipSignerTypeSchema = Schema.Literals(["device", "passkey", "recovery"]);
type MembershipSignerType = Schema.Schema.Type<typeof MembershipSignerTypeSchema>;

const MembershipSignerSchema = Schema.StructWithRest(
	Schema.Struct({ type: MembershipSignerTypeSchema, kid: Base64UrlDigest }),
	[Schema.Record(Schema.String, Schema.Unknown)],
);
type MembershipSigner = Schema.Schema.Type<typeof MembershipSignerSchema>;

export const MembershipHeadSchema = Schema.Struct({ seq: NonNegativeInt, hash: Base64UrlDigest });
export type MembershipHead = Schema.Schema.Type<typeof MembershipHeadSchema>;

export const PrincipalRecordSchema = Schema.StructWithRest(
	Schema.Struct({
		principalId: NonEmptyString,
		kind: MembershipPrincipalKindSchema,
		role: MembershipRoleSchema,
		name: NonEmptyString,
		sig: P256PublicJwkSchema,
		kx: Schema.optionalKey(P256PublicJwkSchema),
		nx: Base64UrlDigest,
		capabilities: Schema.Array(NonEmptyString),
		notAfter: Schema.NullOr(NonNegativeInt),
		via: NonEmptyString,
		hostId: Schema.optionalKey(NonEmptyString),
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);
export type PrincipalRecord = Schema.Schema.Type<typeof PrincipalRecordSchema>;

const RecoverySetBodySchema = Schema.StructWithRest(
	Schema.Struct({ sig: P256PublicJwkSchema, kx: P256PublicJwkSchema }),
	[Schema.Record(Schema.String, Schema.Unknown)],
);
type RecoverySetBody = Schema.Schema.Type<typeof RecoverySetBodySchema>;

export const GenesisBodySchema = Schema.StructWithRest(
	Schema.Struct({
		device: PrincipalRecordSchema,
		origin: Schema.NullOr(NonEmptyString),
		rpId: Schema.NullOr(NonEmptyString),
		recovery: Schema.optionalKey(RecoverySetBodySchema),
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);
type GenesisBody = Schema.Schema.Type<typeof GenesisBodySchema>;

const AddPrincipalBodySchema = PrincipalRecordSchema;
type AddPrincipalBody = PrincipalRecord;

const RevokePrincipalBodySchema = Schema.StructWithRest(
	Schema.Struct({ principalId: NonEmptyString, reason: Schema.optionalKey(NonEmptyString) }),
	[Schema.Record(Schema.String, Schema.Unknown)],
);
type RevokePrincipalBody = Schema.Schema.Type<typeof RevokePrincipalBodySchema>;

const RotateKeyBodySchema = Schema.StructWithRest(
	Schema.Struct({
		principalId: NonEmptyString,
		sig: Schema.optionalKey(P256PublicJwkSchema),
		kx: Schema.optionalKey(P256PublicJwkSchema),
		nx: Schema.optionalKey(Base64UrlDigest),
		role: Schema.optionalKey(MembershipRoleSchema),
		notAfter: Schema.optionalKey(Schema.NullOr(NonNegativeInt)),
		name: Schema.optionalKey(NonEmptyString),
		capabilities: Schema.optionalKey(Schema.Array(NonEmptyString)),
		selfSig: Schema.optionalKey(Base64UrlEs256),
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);
type RotateKeyBody = Schema.Schema.Type<typeof RotateKeyBodySchema>;

const PasskeyGrantActionSchema = Schema.Literals(["enroll", "revoke", "countersign", "veto"]);

const PasskeyGrantBodySchema = Schema.StructWithRest(
	Schema.Struct({
		action: Schema.optionalKey(PasskeyGrantActionSchema),
		credId: Schema.optionalKey(Base64UrlString),
		publicKey: Schema.optionalKey(P256PublicJwkSchema),
		rpId: Schema.optionalKey(NonEmptyString),
		transports: Schema.optionalKey(Schema.Array(NonEmptyString)),
		targetSeq: Schema.optionalKey(NonNegativeInt),
		targetHash: Schema.optionalKey(Base64UrlDigest),
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);
type PasskeyGrantBody = Schema.Schema.Type<typeof PasskeyGrantBodySchema>;

const MembershipOpSchema = Schema.Literals([
	"genesis",
	"add_principal",
	"revoke_principal",
	"rotate_key",
	"passkey_grant",
	"recovery_set",
]);
type MembershipOp = Schema.Schema.Type<typeof MembershipOpSchema>;

export const MembershipEntryEnvelopeSchema = Schema.StructWithRest(
	Schema.Struct({
		v: Schema.Literal(1),
		seq: NonNegativeInt,
		prev: Schema.NullOr(Base64UrlDigest),
		account: Schema.optionalKey(NonEmptyString),
		ts: NonNegativeInt,
		op: MembershipOpSchema,
		body: Schema.Record(Schema.String, Schema.Unknown),
		signer: MembershipSignerSchema,
		sig: Schema.Union([Base64UrlEs256, WebAuthnAssertionSchema]),
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);
export type SignedMembershipEntry = Schema.Schema.Type<typeof MembershipEntryEnvelopeSchema>;

const MembershipDraftEnvelopeSchema = Schema.StructWithRest(
	Schema.Struct({
		v: Schema.Literal(1),
		seq: NonNegativeInt,
		prev: Schema.NullOr(Base64UrlDigest),
		account: Schema.optionalKey(NonEmptyString),
		ts: NonNegativeInt,
		op: MembershipOpSchema,
		body: Schema.Record(Schema.String, Schema.Unknown),
		signer: MembershipSignerSchema,
	}),
	[Schema.Record(Schema.String, Schema.Unknown)],
);
type MembershipDraft = Schema.Schema.Type<typeof MembershipDraftEnvelopeSchema>;

export interface VerifiedPrincipal {
	readonly record: PrincipalRecord;
	readonly kid: string;
	readonly admissionSigners: readonly [MembershipSignerType, ...MembershipSignerType[]];
	readonly revoked?: {
		readonly by: MembershipSignerType;
		readonly observedAt: number;
		readonly reason?: string;
	};
}

export interface VerifiedPasskey {
	readonly credId: string;
	readonly kid: string;
	readonly publicKey: P256PublicJwk;
	readonly rpId: string;
	readonly transports: readonly string[];
}

export interface VerifiedRecoveryKey {
	readonly sig: P256PublicJwk;
	readonly kx: P256PublicJwk;
	readonly kid: string;
}

export interface PendingMembershipEntry {
	readonly entry: SignedMembershipEntry;
	readonly hash: string;
	readonly observedAt: number;
	readonly rpId: string | null;
}

export type MembershipResolution = "countersigned" | "vetoed" | "aged" | "superseded";

interface MembershipObservation {
	readonly now: number;
	readonly firstSeen?: ReadonlyMap<string, number>;
}

export interface VerifiedMembershipState {
	readonly account: string;
	readonly pinnedGenesis: string;
	readonly head: MembershipHead;
	readonly historyHashes: ReadonlyMap<number, string>;
	readonly principals: ReadonlyMap<string, VerifiedPrincipal>;
	readonly passkeys: ReadonlyMap<string, VerifiedPasskey>;
	readonly recovery: VerifiedRecoveryKey | null;
	readonly pending: ReadonlyMap<number, PendingMembershipEntry>;
	readonly resolutions: ReadonlyMap<number, MembershipResolution>;
	readonly firstSeen: ReadonlyMap<string, number>;
	readonly lastSeenAt: number;
	readonly origin: string | null;
	readonly rpId: string | null;
}

export interface MembershipForkEvidence {
	readonly account: string;
	readonly seq: number;
	readonly verifiedHead: MembershipHead;
	readonly receivedHead: MembershipHead;
	readonly forkId: string;
	readonly message: string;
}

interface MutableMembershipState {
	account: string;
	pinnedGenesis: string;
	head: MembershipHead;
	historyHashes: Map<number, string>;
	principals: Map<string, VerifiedPrincipal>;
	passkeys: Map<string, VerifiedPasskey>;
	recovery: VerifiedRecoveryKey | null;
	pending: Map<number, PendingMembershipEntry>;
	resolutions: Map<number, MembershipResolution>;
	firstSeen: Map<string, number>;
	lastSeenAt: number;
	origin: string | null;
	rpId: string | null;
}

type DecodedOperation =
	| { readonly op: "genesis"; readonly body: GenesisBody }
	| { readonly op: "add_principal"; readonly body: AddPrincipalBody }
	| { readonly op: "revoke_principal"; readonly body: RevokePrincipalBody }
	| { readonly op: "rotate_key"; readonly body: RotateKeyBody }
	| { readonly op: "passkey_grant"; readonly body: PasskeyGrantBody }
	| { readonly op: "recovery_set"; readonly body: RecoverySetBody };

function failRule(
	condition: unknown,
	code: MembershipErrorCode,
	seq: number,
	message: string,
): asserts condition {
	if (!condition) {
		throw new MembershipError({ code, seq, message });
	}
}

function validateControlPlaneBinding(
	origin: string | null,
	rpId: string | null,
	seq: number,
): void {
	if (origin === null && rpId === null) return;
	failRule(
		origin !== null && rpId !== null && rpId.length > 0,
		"invalid_entry",
		seq,
		"Control plane origin and rpId must both be null or both be set",
	);
	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		throw new MembershipError({
			code: "invalid_entry",
			seq,
			message: "Control plane origin must be a valid URL",
		});
	}
	failRule(
		(url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "localhost")) &&
			url.origin === origin &&
			(url.hostname === rpId || url.hostname.endsWith(`.${rpId}`)),
		"invalid_entry",
		seq,
		"Control plane origin must match rpId over HTTPS or localhost HTTP",
	);
}

export function jwkThumbprint(jwk: P256PublicJwk): string {
	if (typeof jwk !== "object" || jwk === null || Array.isArray(jwk)) {
		throw new MembershipError({
			code: "invalid_entry",
			seq: 0,
			message: "Public JWK must be an object",
		});
	}
	if (Object.hasOwn(jwk, "d") && "d" in jwk && jwk.d !== undefined) {
		throw new MembershipError({
			code: "invalid_entry",
			seq: 0,
			message: "Public JWK must not contain private coordinate d",
		});
	}
	const validated = decodeSchemaOrThrow(P256PublicJwkSchema, jwk, "invalid_entry", 0);
	p256JwkToPublicKey(validated);
	return base64UrlEncode(
		sha256(
			canonicalBytes({ crv: validated.crv, kty: validated.kty, x: validated.x, y: validated.y }),
		),
	);
}

export function hostIdFromSigningKey(jwk: P256PublicJwk): string {
	const validated = decodeSchemaOrThrow(P256PublicJwkSchema, jwk, "invalid_entry", 0);
	return `host_${base32Encode(sha256(canonicalBytes(validated))).slice(0, 26)}`;
}

export function accountIdFromGenesis(rawGenesis: unknown): string {
	const entry = decodeSchemaOrThrow(
		MembershipEntryEnvelopeSchema,
		rawGenesis,
		"invalid_genesis",
		0,
	);
	failRule(
		entry.seq === 0 && entry.prev === null && entry.op === "genesis",
		"invalid_genesis",
		0,
		"Genesis entry must have seq 0, prev null, and op genesis",
	);
	return `acct_${base32Encode(sha256(canonicalBytes(rawGenesis))).slice(0, 26)}`;
}

function decodeSchemaOrThrow<S extends Schema.Top>(
	schema: S,
	input: unknown,
	code: MembershipErrorCode,
	seq: number,
): S["Type"] {
	try {
		return Schema.decodeUnknownSync(
			schema as unknown as Schema.Codec<S["Type"], unknown, never, never>,
		)(input);
	} catch (error) {
		throw new MembershipError({
			code,
			seq,
			message: error instanceof Error ? error.message : String(error),
		});
	}
}

function membershipSigningBytes(rawEntry: unknown): CryptoBytes {
	if (typeof rawEntry !== "object" || rawEntry === null || Array.isArray(rawEntry)) {
		throw new MembershipError({
			code: "invalid_entry",
			seq: 0,
			message: "Membership entry must be a plain object",
		});
	}
	// invariant(02 §2.1): verify signature over the original raw entry minus sig to preserve unknown fields
	const descriptors = Object.getOwnPropertyDescriptors(rawEntry);
	delete descriptors.sig;
	const unsigned = Object.defineProperties({}, descriptors);
	return canonicalBytes(unsigned);
}

function membershipSigningDigest(rawEntry: unknown): string {
	return base64UrlEncode(sha256(membershipSigningBytes(rawEntry)));
}

function canonicalizePasskeyAssertion(assertion: unknown, seq = 0): WebAuthnAssertion {
	const parsed = decodeSchemaOrThrow(WebAuthnAssertionInputSchema, assertion, "passkey_error", seq);
	failRule(
		parsed.id === parsed.rawId,
		"passkey_error",
		seq,
		"WebAuthn assertion id and rawId must match",
	);
	let canonicalDerBase64: string;
	try {
		const rawSig = normalizeLowS(signatureFromDer(base64UrlDecode(parsed.response.signature)));
		canonicalDerBase64 = base64UrlEncode(signatureToDer(rawSig));
	} catch {
		throw new MembershipError({
			code: "passkey_error",
			seq,
			message: "WebAuthn assertion signature must be a valid ES256 DER signature",
		});
	}
	return {
		id: parsed.id,
		rawId: parsed.rawId,
		type: "public-key",
		response: {
			clientDataJSON: parsed.response.clientDataJSON,
			authenticatorData: parsed.response.authenticatorData,
			signature: canonicalDerBase64,
		},
	};
}

function assertCanonicalStoredPasskeyAssertion(rawSig: unknown, seq: number): WebAuthnAssertion {
	failRule(
		typeof rawSig === "object" && rawSig !== null && !Array.isArray(rawSig),
		"invalid_signature",
		seq,
		"Stored passkey assertion must be a plain object",
	);
	const assertionKeys = Object.keys(rawSig);
	// invariant(04 §2.3): forbid unauthenticated wrapper metadata so one WebAuthn assertion has one unique entry hash
	failRule(
		assertionKeys.length === ALLOWED_ASSERTION_KEYS.size &&
			assertionKeys.every((key) => ALLOWED_ASSERTION_KEYS.has(key)),
		"invalid_signature",
		seq,
		"Stored passkey assertion must contain only canonical authenticated fields",
	);
	const rawResponse = (rawSig as Record<string, unknown>).response;
	failRule(
		typeof rawResponse === "object" && rawResponse !== null && !Array.isArray(rawResponse),
		"invalid_signature",
		seq,
		"Stored passkey assertion response must be a plain object",
	);
	const responseKeys = Object.keys(rawResponse);
	failRule(
		responseKeys.length === ALLOWED_ASSERTION_RESPONSE_KEYS.size &&
			responseKeys.every((key) => ALLOWED_ASSERTION_RESPONSE_KEYS.has(key)),
		"invalid_signature",
		seq,
		"Stored passkey assertion response must contain only clientDataJSON, authenticatorData, and signature",
	);
	const parsed = decodeSchemaOrThrow(WebAuthnAssertionSchema, rawSig, "invalid_signature", seq);
	failRule(
		parsed.id === parsed.rawId,
		"invalid_signature",
		seq,
		"Stored passkey assertion id and rawId must match",
	);
	let rawSigBytes: CryptoBytes;
	try {
		rawSigBytes = signatureFromDer(base64UrlDecode(parsed.response.signature));
	} catch {
		throw new MembershipError({
			code: "invalid_signature",
			seq,
			message: "Stored passkey assertion signature is not canonical DER",
		});
	}
	failRule(
		isCanonicalLowS(rawSigBytes) &&
			base64UrlEncode(signatureToDer(rawSigBytes)) === parsed.response.signature,
		"invalid_signature",
		seq,
		"Stored passkey assertion signature must be canonical low-S DER",
	);
	return parsed;
}

export function membershipEntryHash(rawEntry: unknown): string {
	const entry = decodeSchemaOrThrow(MembershipEntryEnvelopeSchema, rawEntry, "invalid_entry", 0);
	if (typeof entry.sig !== "string") {
		const rawSig =
			typeof rawEntry === "object" && rawEntry !== null
				? (rawEntry as Record<string, unknown>).sig
				: undefined;
		assertCanonicalStoredPasskeyAssertion(rawSig, entry.seq);
	}
	return base64UrlEncode(sha256(canonicalBytes(rawEntry)));
}

function membershipRotationBytes(body: RotateKeyBody): CryptoBytes {
	const payload: Record<string, unknown> = {};
	if (body.sig !== undefined) payload.sig = body.sig;
	if (body.kx !== undefined) payload.kx = body.kx;
	if (body.nx !== undefined) payload.nx = body.nx;
	return canonicalBytes(payload);
}

export function verifyMembershipEntrySignature(
	rawEntry: unknown,
	publicKey: P256PublicJwk,
): boolean {
	try {
		const entry = Schema.decodeUnknownSync(MembershipEntryEnvelopeSchema)(rawEntry);
		if (typeof entry.sig !== "string") return false;
		const kid = jwkThumbprint(publicKey);
		if (kid !== entry.signer.kid) return false;
		const sigBytes = base64UrlDecode(entry.sig);
		// invariant(04 §2.3): require canonical low-S raw signatures so one decision cannot hash to two valid entries
		if (!isCanonicalLowS(sigBytes)) return false;
		const bytes = membershipSigningBytes(rawEntry);
		return p256Verify(publicKey, bytes, sigBytes, "raw");
	} catch {
		return false;
	}
}

function verifyWebAuthnPasskeyAssertion(
	rawEntry: unknown,
	assertion: WebAuthnAssertion,
	passkey: VerifiedPasskey,
	binding: { readonly origin: string | null; readonly rpId: string | null },
): boolean {
	try {
		const rawSig =
			typeof rawEntry === "object" && rawEntry !== null
				? (rawEntry as Record<string, unknown>).sig
				: undefined;
		const canonicalAssertion = assertCanonicalStoredPasskeyAssertion(
			rawSig !== undefined ? rawSig : assertion,
			0,
		);
		if (
			binding.origin === null ||
			binding.rpId === null ||
			passkey.rpId !== binding.rpId ||
			canonicalAssertion.id !== passkey.credId ||
			canonicalAssertion.rawId !== passkey.credId
		) {
			return false;
		}
		const clientBytes = base64UrlDecode(canonicalAssertion.response.clientDataJSON);
		const parsedClientJson: unknown = JSON.parse(TEXT_DECODER.decode(clientBytes));
		if (
			typeof parsedClientJson !== "object" ||
			parsedClientJson === null ||
			Array.isArray(parsedClientJson) ||
			Object.hasOwn(parsedClientJson, "topOrigin")
		) {
			return false;
		}
		const clientData = Schema.decodeUnknownSync(WebAuthnClientDataSchema)(parsedClientJson);
		const expectedChallenge = membershipSigningDigest(rawEntry);
		if (
			clientData.origin !== binding.origin ||
			!constantTimeEqual(
				TEXT_ENCODER.encode(clientData.challenge),
				TEXT_ENCODER.encode(expectedChallenge),
			)
		) {
			return false;
		}
		const authData = base64UrlDecode(canonicalAssertion.response.authenticatorData);
		const flags = authData[32] ?? 0;
		const userPresentAndVerified = (flags & 0x05) === 0x05;
		const hasAttestedCredentialData = (flags & 0x40) !== 0;
		const hasExtensionData = (flags & 0x80) !== 0;
		if (
			authData.length < 37 ||
			!userPresentAndVerified ||
			hasAttestedCredentialData ||
			(!hasExtensionData && authData.length !== 37)
		) {
			return false;
		}
		const expectedRpIdHash = sha256(TEXT_ENCODER.encode(binding.rpId));
		if (!constantTimeEqual(authData.subarray(0, 32), expectedRpIdHash)) {
			return false;
		}
		const signedPayload = concatBytes(authData, sha256(clientBytes));
		const derSig = base64UrlDecode(canonicalAssertion.response.signature);
		const rawSigBytes = signatureFromDer(derSig);
		if (!isCanonicalLowS(rawSigBytes)) return false;
		return p256Verify(passkey.publicKey, signedPayload, rawSigBytes, "raw");
	} catch {
		return false;
	}
}

export function createWebAuthnPasskeyAssertion(
	draft: MembershipDraft,
	params: {
		readonly credId: string;
		readonly privateKey: Uint8Array;
		readonly origin: string;
		readonly rpId: string;
		readonly signCount?: number;
	},
): WebAuthnAssertion {
	const validated = decodeSchemaOrThrow(
		MembershipDraftEnvelopeSchema,
		draft,
		"invalid_entry",
		draft.seq,
	);
	failRule(
		validated.signer.type === "passkey",
		"passkey_error",
		validated.seq,
		"WebAuthn assertion requires a passkey signer",
	);
	const challenge = membershipSigningDigest(validated);
	const clientDataBytes = toOwnedBytes(
		TEXT_ENCODER.encode(
			JSON.stringify({
				type: "webauthn.get",
				challenge,
				origin: params.origin,
				crossOrigin: false,
			}),
		),
	);
	const authData = new Uint8Array(37);
	authData.set(sha256(TEXT_ENCODER.encode(params.rpId)), 0);
	authData[32] = 0x05;
	new DataView(authData.buffer).setUint32(33, params.signCount ?? 1, false);
	const signedPayload = concatBytes(authData, sha256(clientDataBytes));
	const derSig = p256Sign(params.privateKey, signedPayload, "der");
	return {
		id: params.credId,
		rawId: params.credId,
		type: "public-key",
		response: {
			clientDataJSON: base64UrlEncode(clientDataBytes),
			authenticatorData: base64UrlEncode(authData),
			signature: base64UrlEncode(derSig),
		},
	};
}

export function attachPasskeyAssertion(
	draft: MembershipDraft,
	assertion: unknown,
): SignedMembershipEntry {
	const validatedDraft = decodeSchemaOrThrow(
		MembershipDraftEnvelopeSchema,
		draft,
		"invalid_entry",
		draft.seq,
	);
	failRule(
		validatedDraft.signer.type === "passkey",
		"passkey_error",
		validatedDraft.seq,
		"attachPasskeyAssertion requires a passkey signer",
	);
	const canonicalAssertion = canonicalizePasskeyAssertion(assertion, validatedDraft.seq);
	return { ...validatedDraft, sig: canonicalAssertion };
}

function isPrincipalActive(principal: VerifiedPrincipal, atSeconds: number): boolean {
	return (
		principal.revoked === undefined &&
		(principal.record.notAfter === null || atSeconds < principal.record.notAfter)
	);
}

function countActiveAdmins(
	principals: ReadonlyMap<string, VerifiedPrincipal>,
	atSeconds: number,
	excludePrincipalId?: string,
): number {
	let count = 0;
	for (const principal of principals.values()) {
		if (
			principal.record.role === "admin" &&
			principal.record.principalId !== excludePrincipalId &&
			isPrincipalActive(principal, atSeconds)
		) {
			count++;
		}
	}
	return count;
}

function assertLastAdminProtected(
	principals: ReadonlyMap<string, VerifiedPrincipal>,
	atSeconds: number,
	targetPrincipalId: string,
	seq: number,
): void {
	const remaining = countActiveAdmins(principals, atSeconds, targetPrincipalId);
	// invariant(trust last-admin): an account must always retain at least one active administrator
	failRule(
		remaining > 0,
		"last_admin_protected",
		seq,
		`Cannot revoke or demote last active administrator ${targetPrincipalId}`,
	);
}

function isKeyInUse(
	state: MutableMembershipState,
	kid: string,
	options?: { readonly exceptPrincipalId?: string; readonly allowRecoveryKey?: boolean },
): boolean {
	if (!options?.allowRecoveryKey && state.recovery?.kid === kid) return true;
	if (state.passkeys.has(kid)) return true;
	for (const principal of state.principals.values()) {
		if (principal.kid === kid && principal.record.principalId !== options?.exceptPrincipalId) {
			return true;
		}
	}
	return false;
}

function decodeOperation(entry: SignedMembershipEntry): DecodedOperation {
	switch (entry.op) {
		case "genesis":
			return {
				op: "genesis",
				body: decodeSchemaOrThrow(GenesisBodySchema, entry.body, "invalid_genesis", entry.seq),
			};
		case "add_principal":
			return {
				op: "add_principal",
				body: decodeSchemaOrThrow(AddPrincipalBodySchema, entry.body, "invalid_entry", entry.seq),
			};
		case "revoke_principal":
			return {
				op: "revoke_principal",
				body: decodeSchemaOrThrow(
					RevokePrincipalBodySchema,
					entry.body,
					"invalid_entry",
					entry.seq,
				),
			};
		case "rotate_key":
			return {
				op: "rotate_key",
				body: decodeSchemaOrThrow(RotateKeyBodySchema, entry.body, "invalid_entry", entry.seq),
			};
		case "passkey_grant":
			return {
				op: "passkey_grant",
				body: decodeSchemaOrThrow(PasskeyGrantBodySchema, entry.body, "invalid_entry", entry.seq),
			};
		case "recovery_set":
			return {
				op: "recovery_set",
				body: decodeSchemaOrThrow(RecoverySetBodySchema, entry.body, "invalid_entry", entry.seq),
			};
	}
}

function requiresPasskeyWaitingPeriod(
	operation: DecodedOperation,
	signerType: MembershipSignerType,
): boolean {
	if (signerType !== "passkey") return false;
	if (operation.op === "add_principal" && operation.body.role === "admin") return true;
	if (operation.op === "rotate_key" && operation.body.role === "admin") return true;
	if (operation.op === "passkey_grant" && (operation.body.action ?? "enroll") === "enroll") {
		return true;
	}
	if (operation.op === "recovery_set") return true;
	return false;
}

function verifyAuthorization(
	state: MutableMembershipState,
	entry: SignedMembershipEntry,
	rawEntry: unknown,
	operation: DecodedOperation,
	seenAt: number,
): void {
	const { signer, seq, ts } = entry;
	failRule(operation.op !== "genesis", "invalid_genesis", seq, "Genesis is only valid at seq 0");

	if (signer.type === "passkey") {
		failRule(
			typeof entry.sig !== "string",
			"invalid_signature",
			seq,
			"Passkey signer requires a WebAuthn assertion object",
		);
		const passkey = state.passkeys.get(signer.kid);
		failRule(
			passkey !== undefined &&
				verifyWebAuthnPasskeyAssertion(rawEntry, entry.sig, passkey, {
					origin: state.origin,
					rpId: state.rpId,
				}),
			"invalid_signature",
			seq,
			"Invalid WebAuthn passkey assertion or unenrolled credential",
		);
		const isAllowedPasskeyOp =
			operation.op === "revoke_principal" ||
			(operation.op === "add_principal" &&
				(operation.body.role === "member" || operation.body.role === "admin")) ||
			(operation.op === "rotate_key" &&
				operation.body.role === "admin" &&
				operation.body.sig === undefined &&
				operation.body.kx === undefined &&
				operation.body.nx === undefined &&
				operation.body.notAfter === undefined &&
				operation.body.name === undefined &&
				operation.body.capabilities === undefined &&
				operation.body.selfSig === undefined) ||
			(operation.op === "passkey_grant" && (operation.body.action ?? "enroll") === "enroll") ||
			operation.op === "recovery_set";
		failRule(
			isAllowedPasskeyOp,
			"unauthorized_signer",
			seq,
			`Passkey signer cannot perform ${operation.op}`,
		);
		return;
	}

	failRule(
		typeof entry.sig === "string",
		"invalid_signature",
		seq,
		`${signer.type} signer requires a raw canonical ES256 signature`,
	);

	if (signer.type === "recovery") {
		const isAllowedRecoveryOp =
			operation.op === "add_principal" ||
			operation.op === "revoke_principal" ||
			operation.op === "recovery_set" ||
			(operation.op === "passkey_grant" &&
				((operation.body.action ?? "enroll") === "enroll" || operation.body.action === "revoke"));
		failRule(
			isAllowedRecoveryOp,
			"unauthorized_signer",
			seq,
			`Recovery signer cannot perform ${operation.op}`,
		);
		failRule(
			state.recovery !== null &&
				state.recovery.kid === signer.kid &&
				verifyMembershipEntrySignature(rawEntry, state.recovery.sig),
			"invalid_signature",
			seq,
			"Recovery signer does not match enrolled recovery key or signature is invalid",
		);
		return;
	}

	let signerPrincipal: VerifiedPrincipal | undefined;
	for (const principal of state.principals.values()) {
		if (principal.kid === signer.kid) {
			signerPrincipal = principal;
			break;
		}
	}
	failRule(
		signerPrincipal !== undefined && signerPrincipal.record.role === "admin",
		"unauthorized_signer",
		seq,
		"Signer is not an administrator principal",
	);

	const isVetoWithinWindow =
		operation.op === "passkey_grant" &&
		operation.body.action === "veto" &&
		signerPrincipal.revoked?.by === "passkey" &&
		seenAt - signerPrincipal.revoked.observedAt < MEMBERSHIP_WAITING_PERIOD_SECONDS &&
		(signerPrincipal.record.notAfter === null || ts < signerPrincipal.record.notAfter);

	failRule(
		isPrincipalActive(signerPrincipal, ts) || isVetoWithinWindow,
		"unauthorized_signer",
		seq,
		"Administrator signer is revoked or expired",
	);
	failRule(
		verifyMembershipEntrySignature(rawEntry, signerPrincipal.record.sig),
		"invalid_signature",
		seq,
		"Invalid canonical ES256 signature on membership entry",
	);
}

function validatePrincipalFields(record: PrincipalRecord, ts: number, seq: number): void {
	const isHostKind = record.kind === "host";
	const isHostRole = record.role === "host";
	failRule(
		isHostKind === isHostRole,
		"invalid_entry",
		seq,
		"Host principal kind must pair with host role",
	);
	if (record.kind === "browser") {
		failRule(
			record.notAfter !== null &&
				record.notAfter > ts &&
				record.notAfter - ts <= MEMBERSHIP_BROWSER_MAX_LIFETIME_SECONDS,
			"invalid_expiry",
			seq,
			"Browser principal admission must expire within 30 days",
		);
	}
	if (record.kind === "host" && record.hostId !== undefined) {
		failRule(
			record.hostId === hostIdFromSigningKey(record.sig),
			"invalid_entry",
			seq,
			"Host ID does not match signing key derivation",
		);
	}
	base64UrlDecode(record.nx);
}

function applyOperation(
	state: MutableMembershipState,
	operation: DecodedOperation,
	entry: SignedMembershipEntry,
	seenAt: number,
	countersigned: boolean,
): void {
	const { seq, ts, signer } = entry;
	switch (operation.op) {
		case "genesis":
			throw new MembershipError({
				code: "invalid_genesis",
				seq,
				message: "Genesis entry cannot appear after seq 0",
			});
		case "add_principal": {
			const record = operation.body;
			failRule(
				!state.principals.has(record.principalId),
				"duplicate_principal",
				seq,
				`Principal ${record.principalId} already exists`,
			);
			validatePrincipalFields(record, ts, seq);
			const kid = jwkThumbprint(record.sig);
			failRule(
				!isKeyInUse(state, kid),
				"duplicate_key",
				seq,
				"Signing key thumbprint already belongs to this account",
			);
			if (record.kind === "host" && record.hostId !== undefined) {
				for (const existing of state.principals.values()) {
					failRule(
						existing.record.kind !== "host" || existing.record.hostId !== record.hostId,
						"duplicate_principal",
						seq,
						`Host ID ${record.hostId} is already registered`,
					);
				}
			}
			const admissionSigners: readonly [MembershipSignerType, ...MembershipSignerType[]] =
				countersigned ? [signer.type, "device"] : [signer.type];
			state.principals.set(record.principalId, { record, kid, admissionSigners });
			return;
		}
		case "revoke_principal": {
			const { principalId, reason } = operation.body;
			const existing = state.principals.get(principalId);
			failRule(
				existing !== undefined && existing.revoked === undefined,
				"principal_not_found",
				seq,
				`Principal ${principalId} is absent or already revoked`,
			);
			if (existing.record.role === "admin") {
				assertLastAdminProtected(state.principals, ts, principalId, seq);
			}
			state.principals.set(principalId, {
				...existing,
				revoked: {
					by: signer.type,
					observedAt: seenAt,
					...(reason !== undefined ? { reason } : {}),
				},
			});
			return;
		}
		case "rotate_key": {
			const body = operation.body;
			const existing = state.principals.get(body.principalId);
			failRule(
				existing !== undefined && isPrincipalActive(existing, ts),
				"principal_not_found",
				seq,
				`Principal ${body.principalId} is absent, expired, or revoked`,
			);
			const old = existing.record;
			const nextRole = body.role ?? old.role;
			failRule(
				(old.kind === "host") === (nextRole === "host"),
				"invalid_rotation",
				seq,
				"Rotated role must remain consistent with principal kind",
			);
			const nextNotAfter = body.notAfter === undefined ? old.notAfter : body.notAfter;
			failRule(
				body.notAfter === undefined ||
					old.notAfter === null ||
					(nextNotAfter !== null && nextNotAfter <= old.notAfter),
				"invalid_expiry",
				seq,
				"Principal expiry may only be shortened",
			);
			const rotatesAnyKey =
				body.sig !== undefined || body.kx !== undefined || body.nx !== undefined;
			if (rotatesAnyKey) {
				failRule(
					body.selfSig !== undefined,
					"invalid_rotation",
					seq,
					"Key rotation requires selfSig signed by the current signing key",
				);
				const proofBytes = membershipRotationBytes(body);
				const proofSig = base64UrlDecode(body.selfSig);
				failRule(
					isCanonicalLowS(proofSig) && p256Verify(old.sig, proofBytes, proofSig, "raw"),
					"invalid_rotation",
					seq,
					"Key rotation selfSig failed canonical ES256 verification under previous signing key",
				);
			} else {
				failRule(
					body.selfSig === undefined,
					"invalid_rotation",
					seq,
					"Unexpected selfSig when no key fields are rotated",
				);
			}
			if (old.role === "admin") {
				const remainsActiveAdmin =
					nextRole === "admin" && (nextNotAfter === null || nextNotAfter > ts);
				if (!remainsActiveAdmin) {
					assertLastAdminProtected(state.principals, ts, body.principalId, seq);
				}
			}
			const nextSig = body.sig ?? old.sig;
			const nextKid = body.sig === undefined ? existing.kid : jwkThumbprint(nextSig);
			failRule(
				!isKeyInUse(state, nextKid, { exceptPrincipalId: body.principalId }),
				"duplicate_key",
				seq,
				"Rotated signing key already belongs to another signer",
			);
			if (body.nx !== undefined) {
				base64UrlDecode(body.nx);
			}
			const nextRecord: PrincipalRecord = {
				...old,
				role: nextRole,
				notAfter: nextNotAfter,
				sig: nextSig,
				...(body.kx !== undefined ? { kx: body.kx } : old.kx !== undefined ? { kx: old.kx } : {}),
				nx: body.nx ?? old.nx,
				name: body.name ?? old.name,
				capabilities: body.capabilities ?? old.capabilities,
			};
			const admissionSigners: readonly [MembershipSignerType, ...MembershipSignerType[]] =
				countersigned &&
				existing.record.kind === "browser" &&
				existing.admissionSigners.every((s) => s === "passkey")
					? [existing.admissionSigners[0], "device"]
					: existing.admissionSigners;
			state.principals.set(body.principalId, {
				record: nextRecord,
				kid: nextKid,
				admissionSigners,
			});
			return;
		}
		case "recovery_set": {
			const { sig, kx } = operation.body;
			const kid = jwkThumbprint(sig);
			p256JwkToPublicKey(kx);
			failRule(
				!isKeyInUse(state, kid, { allowRecoveryKey: true }),
				"duplicate_key",
				seq,
				"Recovery signing key already belongs to another signer",
			);
			state.recovery = { sig, kx, kid };
			return;
		}
		case "passkey_grant": {
			const action = operation.body.action ?? "enroll";
			if (action === "enroll") {
				const { credId, publicKey, rpId, transports } = operation.body;
				failRule(
					credId !== undefined && publicKey !== undefined,
					"passkey_error",
					seq,
					"Passkey enrollment requires credId and publicKey",
				);
				failRule(
					state.rpId !== null && (rpId === undefined || rpId === state.rpId),
					"passkey_error",
					seq,
					"Passkey must bind to the current account relying party",
				);
				const kid = jwkThumbprint(publicKey);
				failRule(
					!isKeyInUse(state, kid),
					"duplicate_key",
					seq,
					"Passkey public key already exists on account",
				);
				for (const existing of state.passkeys.values()) {
					failRule(
						existing.credId !== credId,
						"passkey_error",
						seq,
						`Passkey credential ${credId} is already enrolled`,
					);
				}
				state.passkeys.set(kid, {
					credId,
					kid,
					publicKey,
					rpId: state.rpId,
					transports: transports ?? [],
				});
				return;
			}
			if (action === "revoke") {
				const { credId } = operation.body;
				failRule(credId !== undefined, "passkey_error", seq, "Passkey revocation requires credId");
				let foundKid: string | undefined;
				for (const [kid, passkey] of state.passkeys) {
					if (passkey.credId === credId) {
						foundKid = kid;
						break;
					}
				}
				failRule(
					foundKid !== undefined,
					"passkey_error",
					seq,
					`Passkey credential ${credId} is not enrolled`,
				);
				state.passkeys.delete(foundKid);
				return;
			}
			const { targetSeq, targetHash } = operation.body;
			failRule(
				targetSeq !== undefined && targetHash !== undefined,
				"passkey_error",
				seq,
				`${action} requires targetSeq and targetHash`,
			);
			const pending = state.pending.get(targetSeq);
			failRule(
				pending !== undefined && pending.hash === targetHash,
				"passkey_error",
				seq,
				"Pending entry sequence or hash does not match",
			);
			if (action === "countersign") {
				const pendingOp = decodeOperation(pending.entry);
				failRule(
					pendingOp.op !== "passkey_grant" || pending.rpId === state.rpId,
					"passkey_error",
					pending.entry.seq,
					"Pending passkey grant is bound to a previous relying party",
				);
				applyOperation(state, pendingOp, pending.entry, seenAt, true);
			}
			state.pending.delete(targetSeq);
			state.resolutions.set(targetSeq, action === "countersign" ? "countersigned" : "vetoed");
		}
	}
}

function applyAgedInPlace(state: MutableMembershipState, nowSeconds: number): void {
	for (const [seq, pending] of [...state.pending]) {
		if (nowSeconds - pending.observedAt < MEMBERSHIP_WAITING_PERIOD_SECONDS) continue;
		try {
			const pendingOp = decodeOperation(pending.entry);
			failRule(
				pendingOp.op !== "passkey_grant" || pending.rpId === state.rpId,
				"passkey_error",
				pending.entry.seq,
				"Pending passkey grant is bound to a previous relying party",
			);
			applyOperation(state, pendingOp, pending.entry, nowSeconds, false);
			state.resolutions.set(seq, "aged");
		} catch (error) {
			if (!(error instanceof MembershipError)) throw error;
			state.resolutions.set(seq, "superseded");
		}
		state.pending.delete(seq);
	}
}

function cloneToMutable(state: VerifiedMembershipState): MutableMembershipState {
	return {
		account: state.account,
		pinnedGenesis: state.pinnedGenesis,
		head: { seq: state.head.seq, hash: state.head.hash },
		historyHashes: new Map(state.historyHashes),
		principals: new Map(state.principals),
		passkeys: new Map(state.passkeys),
		recovery: state.recovery,
		pending: new Map(state.pending),
		resolutions: new Map(state.resolutions),
		firstSeen: new Map(state.firstSeen),
		lastSeenAt: state.lastSeenAt,
		origin: state.origin,
		rpId: state.rpId,
	};
}

function freezeState(state: MutableMembershipState): VerifiedMembershipState {
	return {
		account: state.account,
		pinnedGenesis: state.pinnedGenesis,
		head: { seq: state.head.seq, hash: state.head.hash },
		historyHashes: state.historyHashes,
		principals: state.principals,
		passkeys: state.passkeys,
		recovery: state.recovery,
		pending: state.pending,
		resolutions: state.resolutions,
		firstSeen: state.firstSeen,
		lastSeenAt: state.lastSeenAt,
		origin: state.origin,
		rpId: state.rpId,
	};
}

export function applyAgedPendingEntries(
	state: VerifiedMembershipState,
	nowSeconds: number,
): VerifiedMembershipState {
	failRule(
		Number.isSafeInteger(nowSeconds) && nowSeconds >= 0,
		"invalid_observation_time",
		state.head.seq,
		"Observation time must be a non-negative safe integer",
	);
	if (state.pending.size === 0) return state;
	const next = cloneToMutable(state);
	applyAgedInPlace(next, nowSeconds);
	return freezeState(next);
}

function applySuffixSteps(
	state: MutableMembershipState,
	rawSuffix: readonly unknown[],
	observation: MembershipObservation,
): void {
	failRule(
		Number.isSafeInteger(observation.now) && observation.now >= 0,
		"invalid_observation_time",
		state.head.seq,
		"Observation time must be a non-negative safe integer",
	);
	let expectedSeq = state.head.seq + 1;
	let previousHash = state.head.hash;
	let seenAt = state.lastSeenAt;

	for (const raw of rawSuffix) {
		const entry = decodeSchemaOrThrow(
			MembershipEntryEnvelopeSchema,
			raw,
			"invalid_entry",
			expectedSeq,
		);
		failRule(
			entry.account === state.account && entry.seq === expectedSeq && entry.prev === previousHash,
			"invalid_chain_link",
			expectedSeq,
			`Entry ${expectedSeq} does not extend verified head ${state.head.seq}`,
		);
		const operation = decodeOperation(entry);
		const entryHash = membershipEntryHash(raw);
		const observedAt =
			observation.firstSeen?.get(entryHash) ?? state.firstSeen.get(entryHash) ?? observation.now;
		failRule(
			Number.isSafeInteger(observedAt) && observedAt >= seenAt && observedAt <= observation.now,
			"invalid_observation_time",
			expectedSeq,
			"Entry observation timestamps must be monotonic and no later than now",
		);
		seenAt = observedAt;
		state.firstSeen.set(entryHash, seenAt);
		applyAgedInPlace(state, seenAt);
		verifyAuthorization(state, entry, raw, operation, seenAt);
		if (requiresPasskeyWaitingPeriod(operation, entry.signer.type)) {
			const dryRun: MutableMembershipState = {
				...state,
				principals: new Map(state.principals),
				passkeys: new Map(state.passkeys),
				pending: new Map(state.pending),
				resolutions: new Map(state.resolutions),
			};
			applyOperation(dryRun, operation, entry, seenAt, false);
			state.pending.set(expectedSeq, {
				entry,
				hash: entryHash,
				observedAt: seenAt,
				rpId: state.rpId,
			});
		} else {
			applyOperation(state, operation, entry, seenAt, false);
		}
		previousHash = entryHash;
		state.historyHashes.set(expectedSeq, entryHash);
		state.head = { seq: expectedSeq, hash: entryHash };
		state.lastSeenAt = seenAt;
		expectedSeq++;
	}
	applyAgedInPlace(state, observation.now);
}

export function verifyMembershipChain(
	pinnedGenesisHash: string,
	rawEntries: readonly unknown[],
	observation: MembershipObservation,
): VerifiedMembershipState {
	failRule(
		Number.isSafeInteger(observation.now) && observation.now >= 0,
		"invalid_observation_time",
		0,
		"Observation time must be a non-negative safe integer",
	);
	failRule(rawEntries.length > 0, "invalid_genesis", 0, "Membership chain cannot be empty");
	const rawGenesis = rawEntries[0];
	const genesis = decodeSchemaOrThrow(
		MembershipEntryEnvelopeSchema,
		rawGenesis,
		"invalid_genesis",
		0,
	);
	const genesisHash = membershipEntryHash(rawGenesis);
	failRule(
		genesis.seq === 0 &&
			genesis.prev === null &&
			genesis.account === undefined &&
			genesis.op === "genesis" &&
			genesis.signer.type === "device" &&
			typeof genesis.sig === "string" &&
			genesisHash === pinnedGenesisHash,
		"invalid_genesis",
		0,
		"Genesis entry does not match pinned genesis hash",
	);
	const genesisOp = decodeOperation(genesis);
	failRule(genesisOp.op === "genesis", "invalid_genesis", 0, "Expected genesis operation");
	const { device, origin, rpId, recovery } = genesisOp.body;
	validateControlPlaneBinding(origin, rpId, 0);
	failRule(
		device.kind === "device" && device.role === "admin" && device.notAfter === null,
		"invalid_genesis",
		0,
		"Genesis device must be an unexpired administrator device",
	);
	base64UrlDecode(device.nx);
	failRule(
		verifyMembershipEntrySignature(rawGenesis, device.sig),
		"invalid_signature",
		0,
		"Genesis self-signature failed canonical verification",
	);
	const account = accountIdFromGenesis(rawGenesis);
	const genesisKid = jwkThumbprint(device.sig);
	let initialRecovery: VerifiedRecoveryKey | null = null;
	if (recovery !== undefined) {
		const recoveryKid = jwkThumbprint(recovery.sig);
		p256JwkToPublicKey(recovery.kx);
		failRule(
			recoveryKid !== genesisKid,
			"duplicate_key",
			0,
			"Initial recovery key must differ from genesis device signing key",
		);
		initialRecovery = { sig: recovery.sig, kx: recovery.kx, kid: recoveryKid };
	}
	const state: MutableMembershipState = {
		account,
		pinnedGenesis: pinnedGenesisHash,
		head: { seq: 0, hash: genesisHash },
		historyHashes: new Map([[0, genesisHash]]),
		principals: new Map([
			[device.principalId, { record: device, kid: genesisKid, admissionSigners: ["device"] }],
		]),
		passkeys: new Map(),
		recovery: initialRecovery,
		pending: new Map(),
		resolutions: new Map(),
		firstSeen: new Map(),
		lastSeenAt: 0,
		origin,
		rpId,
	};
	applySuffixSteps(state, rawEntries.slice(1), observation);
	return freezeState(state);
}

export function verifyMembershipSuffix(
	priorState: VerifiedMembershipState,
	rawSuffix: readonly unknown[],
	observation: MembershipObservation,
): VerifiedMembershipState {
	const next = cloneToMutable(priorState);
	applySuffixSteps(next, rawSuffix, observation);
	return freezeState(next);
}

export function detectMembershipFork(
	state: VerifiedMembershipState,
	claimedHead: MembershipHead,
): MembershipForkEvidence | undefined {
	if (claimedHead.seq > state.head.seq) return undefined;
	const knownHash = state.historyHashes.get(claimedHead.seq);
	if (knownHash === undefined || knownHash === claimedHead.hash) return undefined;
	const verifiedHead: MembershipHead = { seq: claimedHead.seq, hash: knownHash };
	const sortedHashes = [verifiedHead.hash, claimedHead.hash].sort();
	return {
		account: state.account,
		seq: claimedHead.seq,
		verifiedHead,
		receivedHead: claimedHead,
		forkId: JSON.stringify([state.account, claimedHead.seq, ...sortedHashes]),
		message: `Membership history fork detected at seq ${claimedHead.seq}`,
	};
}

export function createGenesisEntry(
	body: GenesisBody,
	privateKey: Uint8Array,
	ts: number,
): SignedMembershipEntry {
	const validatedBody = decodeSchemaOrThrow(GenesisBodySchema, body, "invalid_genesis", 0);
	validateControlPlaneBinding(validatedBody.origin, validatedBody.rpId, 0);
	const kid = jwkThumbprint(validatedBody.device.sig);
	const draft: MembershipDraft = {
		v: 1,
		seq: 0,
		prev: null,
		ts,
		op: "genesis",
		body: validatedBody,
		signer: { type: "device", kid },
	};
	return signMembershipEntry(draft, privateKey);
}

export function createNextMembershipEntry(
	previousRaw: unknown,
	input: {
		readonly op: Exclude<MembershipOp, "genesis">;
		readonly ts: number;
		readonly body: Record<string, unknown>;
		readonly signer: MembershipSigner;
	},
): MembershipDraft {
	const previous = decodeSchemaOrThrow(
		MembershipEntryEnvelopeSchema,
		previousRaw,
		"invalid_entry",
		0,
	);
	const account = previous.account ?? accountIdFromGenesis(previousRaw);
	const prev = membershipEntryHash(previousRaw);
	return {
		v: 1,
		account,
		seq: previous.seq + 1,
		prev,
		ts: input.ts,
		op: input.op,
		body: input.body,
		signer: input.signer,
	};
}

export function signMembershipEntry(
	draft: MembershipDraft,
	privateKey: Uint8Array,
): SignedMembershipEntry {
	const validated = decodeSchemaOrThrow(
		MembershipDraftEnvelopeSchema,
		draft,
		"invalid_entry",
		draft.seq,
	);
	failRule(
		validated.signer.type !== "passkey",
		"passkey_error",
		validated.seq,
		"Passkey entries must be signed via WebAuthn assertion and attachPasskeyAssertion",
	);
	const sigBytes = p256Sign(privateKey, membershipSigningBytes(validated), "raw");
	return { ...validated, sig: base64UrlEncode(sigBytes) };
}

export function verifyMembershipChainEffect(
	pinnedGenesisHash: string,
	rawEntries: readonly unknown[],
	firstSeen?: ReadonlyMap<string, number>,
): Effect.Effect<VerifiedMembershipState, MembershipError> {
	return Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis;
		const now = Math.floor(nowMs / 1000);
		return yield* Effect.try({
			try: () =>
				verifyMembershipChain(pinnedGenesisHash, rawEntries, {
					now,
					...(firstSeen !== undefined ? { firstSeen } : {}),
				}),
			catch: (error) =>
				error instanceof MembershipError
					? error
					: new MembershipError({
							code: "invalid_entry",
							seq: 0,
							message: error instanceof Error ? error.message : String(error),
						}),
		});
	});
}

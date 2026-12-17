import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { sha256Hex, signedBytes } from "./canonical.ts";
import {
	base64UrlDecode,
	constantTimeEqual,
	hexDecode,
	parseEd25519PublicKeyRaw,
} from "./crypto.ts";
import {
	isUpgradeAllowedFrom,
	RELEASE_ADVISORY_DOMAIN,
	RELEASE_MANIFEST_DOMAIN,
	type ReleaseAdvisory,
	type ReleaseAdvisoryFeed,
	ReleaseAdvisoryFeedSchema,
	type ReleaseArtifact,
	type ReleaseFeed,
	ReleaseFeedSchema,
	type ReleaseManifest,
	ReleaseManifestSchema,
	type ReleaseTarget,
	resolveInstantMs,
	type StandardReleaseChannel,
	selectArtifactForTarget,
	UPDATE_FEED_DOMAIN,
} from "./release.ts";

type ReleaseVerifyErrorCode =
	| "invalid_manifest"
	| "invalid_feed"
	| "invalid_signature"
	| "channel_mismatch"
	| "downgrade_rejected"
	| "missing_target_artifact"
	| "digest_mismatch"
	| "size_mismatch";

export class ReleaseVerifyError extends Data.TaggedError("ReleaseVerifyError")<{
	readonly code: ReleaseVerifyErrorCode;
	readonly message: string;
	readonly detail?: string;
}> {}

export interface TrustedEd25519ReleaseKey {
	readonly keyId: string;
	readonly publicKey: CryptoKey | Uint8Array | JsonWebKey;
}

export interface ReleaseKeyPairEd25519 {
	readonly keyId: string;
	readonly publicKey: CryptoKey;
	readonly privateKey: CryptoKey;
	readonly publicKeySpkiDer: Uint8Array<ArrayBuffer>;
}

export async function generateReleaseKeyPairEd25519(
	keyId = "release-ed25519-1",
): Promise<ReleaseKeyPairEd25519> {
	const pair = (await crypto.subtle.generateKey("Ed25519", true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	return {
		keyId,
		publicKey: pair.publicKey,
		privateKey: pair.privateKey,
		publicKeySpkiDer: new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey)),
	};
}

export async function signReleaseManifestEd25519(
	manifest: ReleaseManifest,
	privateKey: CryptoKey,
): Promise<Uint8Array<ArrayBuffer>> {
	return new Uint8Array(
		await crypto.subtle.sign("Ed25519", privateKey, signedBytes(RELEASE_MANIFEST_DOMAIN, manifest)),
	);
}

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;

export function decodeReleaseSignature(signature: Uint8Array | string): Uint8Array<ArrayBuffer> {
	if (signature instanceof Uint8Array) return new Uint8Array(signature);
	if (/^[A-Za-z0-9_-]+$/u.test(signature)) return base64UrlDecode(signature);
	if (signature.length === 0 || !STRICT_BASE64_RE.test(signature)) {
		throw new Error("Invalid base64 release signature.");
	}
	return Uint8Array.from(atob(signature), (char) => char.charCodeAt(0));
}

export const ED25519_JWK_X_RE = /^[A-Za-z0-9_-]{43}$/u;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

export function normalizeTrustedEd25519Jwk(
	candidate: unknown,
): JsonWebKey & { readonly kid?: string } {
	if (
		!isPlainRecord(candidate) ||
		candidate.kty !== "OKP" ||
		candidate.crv !== "Ed25519" ||
		"d" in candidate ||
		typeof candidate.x !== "string" ||
		!ED25519_JWK_X_RE.test(candidate.x)
	) {
		throw new Error("Release keys must be public Ed25519 JWKs or raw base64 keys.");
	}
	if (candidate.alg !== undefined && candidate.alg !== "EdDSA" && candidate.alg !== "Ed25519") {
		throw new Error("Unsupported Ed25519 JWK algorithm.");
	}
	if (candidate.kid !== undefined && typeof candidate.kid !== "string") {
		throw new Error("Ed25519 JWK kid must be a string.");
	}
	const rawX = base64UrlDecode(candidate.x);
	if (rawX.byteLength !== 32) {
		throw new Error("Ed25519 JWK x coordinate must decode to 32 bytes.");
	}
	return candidate.alg === "Ed25519"
		? { ...(candidate as JsonWebKey), alg: "EdDSA" }
		: (candidate as JsonWebKey);
}

function isTrustedEd25519CryptoKey(key: unknown): key is CryptoKey {
	if (!(key instanceof CryptoKey)) return false;
	return (
		key.type === "public" &&
		typeof key.algorithm === "object" &&
		key.algorithm !== null &&
		key.algorithm.name === "Ed25519" &&
		Array.isArray(key.usages) &&
		key.usages.includes("verify")
	);
}

export function parseTrustedReleaseKeys(text: string): readonly TrustedEd25519ReleaseKey[] {
	const parsed = JSON.parse(text) as unknown;
	if (!Array.isArray(parsed)) throw new Error("Release keys must be a JSON array.");
	return parsed.map((entry, index) => {
		if (typeof entry === "string") {
			const rawOrSpki = decodeReleaseSignature(entry);
			parseEd25519PublicKeyRaw(rawOrSpki);
			return { keyId: `release-key-${index}`, publicKey: rawOrSpki };
		}
		const jwk = normalizeTrustedEd25519Jwk(entry);
		return { keyId: jwk.kid ?? `release-key-${index}`, publicKey: jwk };
	});
}

export function importTrustedEd25519PublicKey(
	key: TrustedEd25519ReleaseKey["publicKey"],
): Effect.Effect<CryptoKey, ReleaseVerifyError> {
	if (key instanceof Uint8Array) {
		return Effect.try({
			try: () => parseEd25519PublicKeyRaw(key),
			catch: (cause) =>
				new ReleaseVerifyError({
					code: "invalid_signature",
					message: "Invalid Ed25519 public key bytes.",
					detail: String(cause),
				}),
		}).pipe(
			Effect.flatMap((raw) =>
				Effect.tryPromise({
					try: () => crypto.subtle.importKey("raw", raw, "Ed25519", false, ["verify"]),
					catch: (cause) =>
						new ReleaseVerifyError({
							code: "invalid_signature",
							message: "Failed to import Ed25519 public key bytes.",
							detail: String(cause),
						}),
				}),
			),
		);
	}
	if (isTrustedEd25519CryptoKey(key)) {
		return Effect.succeed(key);
	}
	if (isPlainRecord(key)) {
		return Effect.try({
			try: () => normalizeTrustedEd25519Jwk(key),
			catch: (cause) =>
				new ReleaseVerifyError({
					code: "invalid_signature",
					message: "Invalid Ed25519 public JWK.",
					detail: String(cause),
				}),
		}).pipe(
			Effect.flatMap((jwk) =>
				Effect.tryPromise({
					try: () => crypto.subtle.importKey("jwk", jwk, "Ed25519", false, ["verify"]),
					catch: (cause) =>
						new ReleaseVerifyError({
							code: "invalid_signature",
							message: "Failed to import Ed25519 public JWK.",
							detail: String(cause),
						}),
				}),
			),
		);
	}
	return Effect.fail(
		new ReleaseVerifyError({
			code: "invalid_signature",
			message: "Expected a public Ed25519 key.",
		}),
	);
}

export function verifyEd25519Signature(input: {
	readonly publicKeys: readonly (CryptoKey | TrustedEd25519ReleaseKey)[];
	readonly signature: Uint8Array<ArrayBuffer>;
	readonly payload: Uint8Array<ArrayBuffer>;
}): Effect.Effect<string | undefined> {
	return Effect.gen(function* () {
		if (input.signature.byteLength !== 64) return undefined;
		for (const entry of input.publicKeys) {
			const keyId =
				typeof entry === "object" && entry !== null && "publicKey" in entry ? entry.keyId : "";
			const keyMaterial =
				typeof entry === "object" && entry !== null && "publicKey" in entry
					? entry.publicKey
					: entry;
			const cryptoKey = yield* importTrustedEd25519PublicKey(keyMaterial).pipe(Effect.option);
			if (cryptoKey._tag === "None") continue;
			const verified = yield* Effect.tryPromise({
				try: () => crypto.subtle.verify("Ed25519", cryptoKey.value, input.signature, input.payload),
				catch: () => false,
			}).pipe(Effect.catch(() => Effect.succeed(false)));
			if (verified) return keyId;
		}
		return undefined;
	});
}

const verifyWithAny = (
	keys: readonly TrustedEd25519ReleaseKey[],
	signature: Uint8Array<ArrayBuffer>,
	payload: Uint8Array<ArrayBuffer>,
) => verifyEd25519Signature({ publicKeys: keys, signature, payload });

const fail = (code: ReleaseVerifyErrorCode, message: string, detail?: string) =>
	Effect.fail(
		new ReleaseVerifyError(detail === undefined ? { code, message } : { code, message, detail }),
	);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const AUTHORITY_USERINFO_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*@/u;

function parseUrlWithoutUserinfo(
	raw: string,
	label: string,
): Effect.Effect<URL, ReleaseVerifyError> {
	if (AUTHORITY_USERINFO_RE.test(raw)) {
		return fail("invalid_manifest", `${label} must not include userinfo.`);
	}
	return Effect.try({
		try: () => new URL(raw),
		catch: () =>
			new ReleaseVerifyError({
				code: "invalid_manifest",
				message: `${label} is not a valid URL.`,
			}),
	}).pipe(
		Effect.flatMap((url) =>
			url.username !== "" || url.password !== ""
				? fail("invalid_manifest", `${label} must not include userinfo.`)
				: Effect.succeed(url),
		),
	);
}

export function validateReleaseArtifactUrl(
	artifactUrl: string,
	allowedOrigin: string,
): Effect.Effect<URL, ReleaseVerifyError> {
	return Effect.gen(function* () {
		const url = yield* parseUrlWithoutUserinfo(artifactUrl, "Release artifact URL");
		const allowed = yield* parseUrlWithoutUserinfo(allowedOrigin, "Allowed release origin");
		if (url.origin !== allowed.origin) {
			return yield* fail(
				"invalid_manifest",
				`Release artifact URL origin ${url.origin} does not match allowed origin ${allowed.origin}.`,
			);
		}
		if (url.protocol === "https:") return url;
		if (
			url.protocol === "http:" &&
			allowed.protocol === "http:" &&
			LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) &&
			LOOPBACK_HOSTS.has(allowed.hostname.toLowerCase())
		) {
			return url;
		}
		return yield* fail(
			"invalid_manifest",
			`Release artifact URL must use https: (or loopback http:): ${url.origin}.`,
		);
	});
}

export function verifySignedReleaseFeed(input: {
	readonly feed: unknown;
	readonly signature: Uint8Array;
	readonly trustedPublicKeys: readonly TrustedEd25519ReleaseKey[];
	readonly expectedChannel: string;
}): Effect.Effect<ReleaseFeed, ReleaseVerifyError> {
	return Effect.gen(function* () {
		const feed = yield* Schema.decodeUnknownEffect(ReleaseFeedSchema)(input.feed).pipe(
			Effect.mapError(
				(cause) =>
					new ReleaseVerifyError({
						code: "invalid_feed",
						message: "The update feed failed schema validation.",
						detail: String(cause),
					}),
			),
		);
		const keyId = yield* verifyWithAny(
			input.trustedPublicKeys,
			new Uint8Array(input.signature),
			signedBytes(UPDATE_FEED_DOMAIN, input.feed),
		);
		if (keyId === undefined)
			return yield* fail("invalid_signature", "The update feed signature did not verify.");
		if (feed.channel !== input.expectedChannel)
			return yield* fail(
				"channel_mismatch",
				`The update feed is for ${feed.channel}, not ${input.expectedChannel}.`,
			);
		return feed;
	});
}

export function verifySignedAdvisoryFeed(input: {
	readonly advisories: unknown;
	readonly signature: Uint8Array;
	readonly trustedPublicKeys: readonly TrustedEd25519ReleaseKey[];
	readonly nowMs?: number;
	readonly maxAgeMs?: number;
	readonly lastSeenIssuedAtMs?: number;
	readonly minSequence?: number;
}): Effect.Effect<ReleaseAdvisoryFeed, ReleaseVerifyError> {
	return Effect.gen(function* () {
		const feed = yield* Schema.decodeUnknownEffect(ReleaseAdvisoryFeedSchema)(
			input.advisories,
		).pipe(
			Effect.mapError(
				(cause) =>
					new ReleaseVerifyError({
						code: "invalid_feed",
						message: "The release advisory feed failed schema validation.",
						detail: String(cause),
					}),
			),
		);
		const keyId = yield* verifyWithAny(
			input.trustedPublicKeys,
			new Uint8Array(input.signature),
			signedBytes(RELEASE_ADVISORY_DOMAIN, input.advisories),
		);
		if (keyId === undefined)
			return yield* fail(
				"invalid_signature",
				"The release advisory feed signature did not verify.",
			);
		const nowMs = input.nowMs ?? Date.now();
		const issuedAtMs = feed.issuedAt !== undefined ? resolveInstantMs(feed.issuedAt) : undefined;
		const expiresAtMs = feed.expiresAt !== undefined ? resolveInstantMs(feed.expiresAt) : undefined;
		if (issuedAtMs !== undefined && !Number.isFinite(issuedAtMs)) {
			return yield* fail(
				"invalid_feed",
				"The release advisory feed issuedAt timestamp is invalid.",
			);
		}
		if (expiresAtMs !== undefined) {
			if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
				return yield* fail("invalid_feed", "The release advisory feed has expired.");
			}
			if (issuedAtMs !== undefined && expiresAtMs < issuedAtMs) {
				return yield* fail(
					"invalid_feed",
					"The release advisory feed expiresAt precedes issuedAt.",
				);
			}
		}
		if (input.maxAgeMs !== undefined) {
			if (issuedAtMs === undefined || nowMs - issuedAtMs > input.maxAgeMs) {
				return yield* fail(
					"invalid_feed",
					"The release advisory feed is stale or missing issuedAt.",
				);
			}
		}
		if (input.lastSeenIssuedAtMs !== undefined) {
			if (issuedAtMs === undefined || issuedAtMs < input.lastSeenIssuedAtMs) {
				return yield* fail(
					"downgrade_rejected",
					"The release advisory feed issuedAt regressed below the last seen timestamp.",
				);
			}
		}
		if (input.minSequence !== undefined) {
			if (feed.sequence === undefined || feed.sequence < input.minSequence) {
				return yield* fail(
					"downgrade_rejected",
					"The release advisory feed sequence regressed below the minimum accepted sequence.",
				);
			}
		}
		return feed;
	});
}

export function verifySignedAdvisories(input: {
	readonly advisories: unknown;
	readonly signature: Uint8Array;
	readonly trustedPublicKeys: readonly TrustedEd25519ReleaseKey[];
	readonly nowMs?: number;
	readonly maxAgeMs?: number;
	readonly lastSeenIssuedAtMs?: number;
	readonly minSequence?: number;
}): Effect.Effect<readonly ReleaseAdvisory[], ReleaseVerifyError> {
	return verifySignedAdvisoryFeed(input).pipe(Effect.map((feed) => feed.advisories));
}

export async function signAdvisories(
	feed: ReleaseAdvisoryFeed,
	privateKey: CryptoKey,
): Promise<{ readonly json: string; readonly signature: Uint8Array<ArrayBuffer> }> {
	return {
		json: JSON.stringify(feed),
		signature: new Uint8Array(
			await crypto.subtle.sign("Ed25519", privateKey, signedBytes(RELEASE_ADVISORY_DOMAIN, feed)),
		),
	};
}

export function matchAdvisories(
	advisories: readonly ReleaseAdvisory[],
	capabilities: readonly ReleaseAdvisory[],
): readonly ReleaseAdvisory[] {
	const identity = (kind: string, name: string, version?: string) =>
		JSON.stringify(version === undefined ? [kind, name] : [kind, name, version]);
	const names = new Set(capabilities.map(({ kind, name }) => identity(kind, name)));
	const versions = new Set(
		capabilities.map(({ kind, name, version }) => identity(kind, name, version ?? "")),
	);
	const matched = new Map<string, ReleaseAdvisory>();
	for (const { kind, name, version } of advisories) {
		const key = identity(kind, name, version);
		if (!(version === undefined ? names : versions).has(key)) continue;
		matched.set(key, version === undefined ? { kind, name } : { kind, name, version });
		if (matched.size === 2048) break;
	}
	return [...matched.values()];
}

interface VerifiedReleaseManifest {
	readonly manifest: ReleaseManifest;
	readonly artifact: ReleaseArtifact | undefined;
	readonly verifiedKeyId: string;
}

interface VerifiedReleaseManifestWithArtifact extends VerifiedReleaseManifest {
	readonly artifact: ReleaseArtifact;
}

export interface VerifiedRelease {
	readonly manifest: ReleaseManifest;
	readonly artifact: ReleaseArtifact;
	readonly verifiedKeyId: string;
	readonly computedSha256: string;
	readonly bytes: number;
}

export function verifySignedReleaseManifest(input: {
	readonly manifest: unknown;
	readonly signature: Uint8Array | string;
	readonly trustedPublicKeys: readonly TrustedEd25519ReleaseKey[];
	readonly expectedChannel: string;
	readonly currentVersion?: string;
	readonly target: ReleaseTarget;
}): Effect.Effect<VerifiedReleaseManifestWithArtifact, ReleaseVerifyError>;
export function verifySignedReleaseManifest(input: {
	readonly manifest: unknown;
	readonly signature: Uint8Array | string;
	readonly trustedPublicKeys: readonly TrustedEd25519ReleaseKey[];
	readonly expectedChannel: string;
	readonly currentVersion?: string;
	readonly target?: ReleaseTarget;
}): Effect.Effect<VerifiedReleaseManifest, ReleaseVerifyError>;
export function verifySignedReleaseManifest(input: {
	readonly manifest: unknown;
	readonly signature: Uint8Array | string;
	readonly trustedPublicKeys: readonly TrustedEd25519ReleaseKey[];
	readonly expectedChannel: string;
	readonly currentVersion?: string;
	readonly target?: ReleaseTarget;
}): Effect.Effect<VerifiedReleaseManifest, ReleaseVerifyError> {
	return Effect.gen(function* () {
		const manifest = yield* Schema.decodeUnknownEffect(ReleaseManifestSchema)(input.manifest).pipe(
			Effect.mapError(
				(cause) =>
					new ReleaseVerifyError({
						code: "invalid_manifest",
						message: "The release manifest failed schema validation.",
						detail: String(cause),
					}),
			),
		);
		const signature = yield* Effect.try({
			try: () => decodeReleaseSignature(input.signature),
			catch: (cause) =>
				new ReleaseVerifyError({
					code: "invalid_signature",
					message: "Malformed Ed25519 release signature encoding.",
					detail: String(cause),
				}),
		});
		if (signature.byteLength !== 64)
			return yield* fail(
				"invalid_signature",
				`Ed25519 signature must be 64 bytes; got ${signature.byteLength}.`,
			);
		const verifiedKeyId = yield* verifyWithAny(
			input.trustedPublicKeys,
			signature,
			signedBytes(RELEASE_MANIFEST_DOMAIN, manifest),
		);
		if (verifiedKeyId === undefined)
			return yield* fail(
				"invalid_signature",
				"The release manifest Ed25519 signature did not match any trusted key.",
			);
		if (manifest.channel !== input.expectedChannel)
			return yield* fail(
				"channel_mismatch",
				`Manifest channel "${manifest.channel}" does not match expected channel "${input.expectedChannel}".`,
			);
		if (input.currentVersion !== undefined && !isUpgradeAllowedFrom(manifest, input.currentVersion))
			return yield* fail(
				"downgrade_rejected",
				`Current version ${input.currentVersion} cannot upgrade to ${manifest.version} (minFrom: ${manifest.minFrom}).`,
			);
		let artifact: ReleaseArtifact | undefined;
		if (input.target !== undefined) {
			artifact = selectArtifactForTarget(manifest, input.target);
			if (artifact === undefined)
				return yield* fail(
					"missing_target_artifact",
					`Release ${manifest.version} has no artifact for target ${input.target}.`,
				);
		}
		return { manifest, artifact, verifiedKeyId };
	});
}

export function verifySignedRelease(input: {
	readonly manifest: unknown;
	readonly signature: Uint8Array | string;
	readonly trustedPublicKeys: readonly TrustedEd25519ReleaseKey[];
	readonly expectedChannel: string;
	readonly currentVersion: string;
	readonly target: ReleaseTarget;
	readonly bundleBytes: Uint8Array;
}): Effect.Effect<VerifiedRelease, ReleaseVerifyError> {
	return Effect.gen(function* () {
		const { manifest, artifact, verifiedKeyId } = yield* verifySignedReleaseManifest({
			manifest: input.manifest,
			signature: input.signature,
			trustedPublicKeys: input.trustedPublicKeys,
			expectedChannel: input.expectedChannel,
			currentVersion: input.currentVersion,
			target: input.target,
		});
		if (input.bundleBytes.byteLength !== artifact.bytes)
			return yield* fail(
				"size_mismatch",
				`Bundle size ${input.bundleBytes.byteLength} does not match signed size ${artifact.bytes}.`,
			);
		const computedSha256 = sha256Hex(input.bundleBytes);
		// invariant(R20/00 §5.4): compare bundle SHA-256 digests in constant time before activating an update.
		if (!constantTimeEqual(hexDecode(computedSha256), hexDecode(artifact.sha256)))
			return yield* fail(
				"digest_mismatch",
				`Bundle SHA-256 ${computedSha256} does not match signed digest ${artifact.sha256}.`,
			);
		return {
			manifest,
			artifact,
			verifiedKeyId,
			computedSha256,
			bytes: input.bundleBytes.byteLength,
		};
	});
}

export interface SignedReleaseFiles {
	readonly manifestKey: string;
	readonly artifactKey: string;
	readonly feedKey: string;
	readonly manifest: string;
	readonly feed: string;
}

export async function signRelease(input: {
	readonly origin: string;
	readonly version: string;
	readonly minFrom: string;
	readonly channel: StandardReleaseChannel;
	readonly feedChannel: string;
	readonly manifestName: string;
	readonly target: ReleaseTarget;
	readonly artifactName: string;
	readonly artifactBytes: Uint8Array;
	readonly key: { readonly keyId: string; readonly privateKey: CryptoKey };
	readonly previousManifestUrl?: string;
	readonly releasedAt: string;
	readonly notes?: string;
	readonly rollout?: { readonly percent: number; readonly startedAt: string };
}): Promise<SignedReleaseFiles> {
	const artifactKey = `releases/${input.version}/${input.artifactName}`;
	const manifestKey = `releases/${input.version}/${input.manifestName}`;
	const manifest: ReleaseManifest = {
		version: input.version,
		channel: input.channel,
		minFrom: input.minFrom,
		releasedAt: input.releasedAt,
		artefacts: [
			{
				target: input.target,
				url: new URL(`/${artifactKey}`, input.origin).href,
				sha256: sha256Hex(input.artifactBytes),
				bytes: input.artifactBytes.byteLength,
			},
		],
		notes: input.notes ?? "",
	};
	const signature = await signReleaseManifestEd25519(manifest, input.key.privateKey);
	const feed = {
		channel: input.feedChannel,
		current: new URL(`/${manifestKey}`, input.origin).href,
		previous: input.previousManifestUrl ?? null,
		rollout: input.rollout ?? { percent: 100, startedAt: input.releasedAt },
	};
	const feedSignature = new Uint8Array(
		await crypto.subtle.sign(
			"Ed25519",
			input.key.privateKey,
			signedBytes(UPDATE_FEED_DOMAIN, feed),
		),
	);
	const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
	return {
		manifestKey,
		artifactKey,
		feedKey: `channels/${input.feedChannel}/signed-feed.json`,
		manifest: JSON.stringify({
			domain: RELEASE_MANIFEST_DOMAIN,
			manifest,
			signature: base64(signature),
			keyId: input.key.keyId,
		}),
		feed: JSON.stringify({ feed, signature: base64(feedSignature) }),
	};
}

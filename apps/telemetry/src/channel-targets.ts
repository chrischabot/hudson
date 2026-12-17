import {
	Ed25519Base64SignatureSchema,
	RELEASE_CHANNELS,
	ReleaseError,
} from "@hudson/protocol/release";
import {
	importTrustedEd25519PublicKey,
	normalizeTrustedEd25519Jwk,
	verifyEd25519Signature,
} from "@hudson/protocol/release-signing";
import {
	channelTargetVersion,
	isPlainRecord,
	verifiedChannelTargets,
} from "@hudson/telemetry/product-edge";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ReleaseMapObject, ReleaseMapsPort } from "./crash-frames.ts";

const MAX_TARGET_KEY_LENGTH = 1024;
const decodeBase64Signature = Schema.decodeUnknownOption(Ed25519Base64SignatureSchema);

function importUpdatePublicKeys(
	values: unknown,
): Effect.Effect<readonly CryptoKey[], ReleaseError> {
	return Effect.gen(function* () {
		if (!Array.isArray(values) || values.length === 0) {
			return yield* Effect.fail(
				new ReleaseError({
					code: "invalid_key",
					message: "Supply trusted public update keys",
				}),
			);
		}
		const keys: CryptoKey[] = [];
		for (const candidate of values) {
			const jwk = yield* Effect.try({
				try: () => normalizeTrustedEd25519Jwk(candidate),
				catch: () =>
					new ReleaseError({
						code: "invalid_key",
						message: "Expected a public Ed25519 update JWK",
					}),
			});
			const key = yield* importTrustedEd25519PublicKey(jwk).pipe(
				Effect.mapError(
					() =>
						new ReleaseError({
							code: "invalid_key",
							message: "Failed to import public Ed25519 update JWK",
						}),
				),
			);
			keys.push(key);
		}
		return keys;
	});
}

function verifyUpdateSignature(
	bytes: Uint8Array<ArrayBuffer>,
	signature: Uint8Array<ArrayBuffer>,
	keys: readonly CryptoKey[],
): Effect.Effect<boolean> {
	// @guard:update-signature-verification
	return verifyEd25519Signature({
		publicKeys: keys,
		signature,
		payload: bytes,
	}).pipe(Effect.map((matched) => matched !== undefined));
}

function readJsonObject(file: ReleaseMapObject): Effect.Effect<unknown, unknown> {
	return Effect.gen(function* () {
		const text = yield* Effect.tryPromise(() => file.text());
		const parsed = yield* Effect.try({
			try: () => JSON.parse(text) as unknown,
			catch: (error) => error,
		}).pipe(Effect.option);
		return Option.isSome(parsed) ? parsed.value : undefined;
	});
}

function signedTargets(
	file: ReleaseMapObject,
	channel: string,
	requiredCurrent: string | undefined,
	keys: readonly CryptoKey[],
): Effect.Effect<readonly string[], unknown> {
	return Effect.gen(function* () {
		const raw = yield* readJsonObject(file);
		if (!isPlainRecord(raw)) return [];
		const signatureOption = decodeBase64Signature(raw.signature);
		if (Option.isNone(signatureOption)) return [];
		if (
			requiredCurrent !== undefined &&
			(!isPlainRecord(raw.feed) || channelTargetVersion(raw.feed.current) !== requiredCurrent)
		) {
			return [];
		}
		const signatureBytes = Uint8Array.from(atob(signatureOption.value), (char) =>
			char.charCodeAt(0),
		);
		return yield* verifiedChannelTargets(channel, raw.feed, signatureBytes, (payload, sig) =>
			verifyUpdateSignature(payload, sig, keys),
		);
	});
}

export function readUpdateTargets(
	releases: ReleaseMapsPort,
	publicKeys: string | undefined,
	requested: ReadonlySet<string>,
): Effect.Effect<ReadonlySet<string>, ReleaseError | unknown> {
	return Effect.gen(function* () {
		if (!publicKeys) return new Set<string>();
		const published = yield* Effect.try({
			try: () => JSON.parse(publicKeys) as unknown,
			catch: () =>
				new ReleaseError({
					code: "invalid_key",
					message: "HUDSON_UPDATE_PUBLIC_KEYS must be valid JSON",
				}),
		});
		const keys = yield* importUpdatePublicKeys(published);
		const groups = yield* Effect.forEach(
			RELEASE_CHANNELS,
			(channel) =>
				Effect.gen(function* () {
					const prefix = `channels/${channel}/`;
					const envelope = yield* Effect.tryPromise(() =>
						releases.get(`${prefix}signed-feed.json`),
					);
					if (envelope) {
						return yield* signedTargets(envelope, channel, undefined, keys);
					}
					const feed = yield* Effect.tryPromise(() => releases.get(`${prefix}feed.json`));
					if (!feed) return [];
					const signature = yield* Effect.tryPromise(() => releases.get(`${prefix}feed.json.sig`));
					const readArrayBuffer = signature?.arrayBuffer;
					if (!signature || !readArrayBuffer) return [];
					const feedJson = yield* readJsonObject(feed);
					const sigBuffer = yield* Effect.tryPromise(() => readArrayBuffer.call(signature));
					return yield* verifiedChannelTargets(
						channel,
						feedJson,
						new Uint8Array(sigBuffer),
						(payload, sig) => verifyUpdateSignature(payload, sig, keys),
					);
				}),
			{ concurrency: "unbounded" },
		);
		const verified = new Set<string>(groups.flat());
		for (const target of requested) {
			if (verified.has(target)) continue;
			for (const channel of RELEASE_CHANNELS) {
				const key = `channels/${channel}/targets/${target}/signed-feed.json`;
				if (key.length > MAX_TARGET_KEY_LENGTH) continue;
				const file = yield* Effect.tryPromise(() => releases.get(key));
				if (!file) continue;
				const found = yield* signedTargets(file, channel, target, keys);
				if (!found.includes(target)) continue;
				verified.add(target);
				break;
			}
			if (!verified.has(target)) break;
		}
		return verified;
	});
}

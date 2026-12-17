import { sha256 } from "@hudson/protocol/crypto";
import {
	compareSemVer,
	type ReleaseAdvisory,
	type ReleaseAdvisoryFeed,
	type ReleaseFeed,
	type ReleaseManifest,
	resolveInstantMs,
	SignedReleaseManifestEnvelopeSchema,
	selectArtifactForTarget,
} from "@hudson/protocol/release";
import {
	matchAdvisories,
	parseTrustedReleaseKeys,
	type ReleaseVerifyError,
	type TrustedEd25519ReleaseKey,
	validateReleaseArtifactUrl,
	verifySignedAdvisoryFeed,
	verifySignedReleaseFeed,
	verifySignedReleaseManifest,
} from "@hudson/protocol/release-signing";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HostCallError } from "./errors.ts";
import { releaseTargetForHost } from "./service.ts";

export const MAX_RELEASE_JSON_BYTES = 1024 * 1024;
export const MAX_RELEASE_SIG_BYTES = 4096;

export interface ReleaseSource {
	readonly origin: string;
	readonly channel: string;
	readonly keys: readonly TrustedEd25519ReleaseKey[];
}

export const RELEASE_BUILD_INPUTS = [
	"HUDSON_RELEASE_UPDATE_ORIGIN",
	"HUDSON_RELEASE_PUBLIC_KEYS",
] as const;

export const RELEASE_TRUST_MISSING =
	"This build pins no update origin or release keyset (a release build inlines HUDSON_RELEASE_UPDATE_ORIGIN and HUDSON_RELEASE_PUBLIC_KEYS); set HUDSON_UPDATE_ORIGIN (or --origin) and HUDSON_UPDATE_PUBLIC_KEYS to update it.";

export function releaseTrust(env: NodeJS.ProcessEnv = process.env): {
	readonly origin: string | undefined;
	readonly keysJson: string | undefined;
} {
	return {
		origin: env.HUDSON_UPDATE_ORIGIN || process.env.HUDSON_RELEASE_UPDATE_ORIGIN || undefined,
		keysJson: env.HUDSON_UPDATE_PUBLIC_KEYS || process.env.HUDSON_RELEASE_PUBLIC_KEYS || undefined,
	};
}

export function releaseSource(input: {
	readonly origin: string | undefined;
	readonly keysJson: string | undefined;
	readonly channel?: string | undefined;
}): ReleaseSource | undefined {
	const pinned = releaseTrust({});
	const origin = input.origin || pinned.origin;
	const keysJson = input.keysJson || pinned.keysJson;
	if (!origin || !keysJson) return undefined;
	return {
		origin,
		channel: input.channel ?? "stable",
		keys: parseTrustedReleaseKeys(keysJson),
	};
}

export interface OfferedRelease {
	readonly origin?: string;
	readonly version: string;
	readonly feed: ReleaseFeed;
	readonly manifest: ReleaseManifest;
	readonly signature: string;
	readonly artifactUrl: string | undefined;
}

export interface ReadSignedAdvisoriesOptions {
	readonly nowMs?: number;
	readonly maxAgeMs?: number;
	readonly lastSeenIssuedAtMs?: number;
	readonly minSequence?: number;
}

const failure = (code: HostCallError["code"], error: unknown) =>
	new HostCallError({ code, message: error instanceof Error ? error.message : String(error) });

export async function readResponseBytesCapped(
	response: Response,
	url: string,
	maxBytes: number,
): Promise<Uint8Array> {
	if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
		await response.body?.cancel().catch(() => {});
		throw new Error(`Invalid byte limit ${maxBytes} for ${url}.`);
	}
	const contentLength = response.headers.get("content-length");
	if (contentLength !== null && contentLength.trim() !== "") {
		const declared = Number(contentLength.trim());
		if (Number.isFinite(declared) && declared > maxBytes) {
			await response.body?.cancel().catch(() => {});
			throw new Error(`${url} exceeded maximum size (${declared} > ${maxBytes} bytes).`);
		}
	}
	if (response.body === null) {
		const buf = new Uint8Array(await response.arrayBuffer());
		if (buf.byteLength > maxBytes) {
			throw new Error(`${url} exceeded maximum size (${buf.byteLength} > ${maxBytes} bytes).`);
		}
		return buf;
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value === undefined || value.byteLength === 0) continue;
			total += value.byteLength;
			if (total > maxBytes) {
				await reader.cancel().catch(() => {});
				throw new Error(`${url} exceeded maximum size (> ${maxBytes} bytes).`);
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

const fetchOptional = (url: string, maxBytes: number) =>
	Effect.tryPromise({
		try: async () => {
			const response = await fetch(url, { redirect: "error" });
			if (response.status >= 300 && response.status < 400) {
				await response.body?.cancel().catch(() => {});
				throw new Error(`${url} returned redirect HTTP ${response.status}`);
			}
			if (response.status === 404) {
				await response.body?.cancel().catch(() => {});
				return undefined;
			}
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				throw new Error(`${url} returned HTTP ${response.status}`);
			}
			return readResponseBytesCapped(response, url, maxBytes);
		},
		catch: (error) => failure("unavailable", error),
	});

const fetchBytes = (url: string, maxBytes: number) =>
	fetchOptional(url, maxBytes).pipe(
		Effect.flatMap((bytes) =>
			bytes === undefined
				? Effect.fail(failure("unavailable", `${url} returned HTTP 404`))
				: Effect.succeed(bytes),
		),
	);

const parseJson = (url: string, bytes: Uint8Array) =>
	Effect.try({
		try: () => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown,
		catch: () => failure("invalid", `${url} is not JSON.`),
	});

const fetchJson = (url: string, maxBytes = MAX_RELEASE_JSON_BYTES) =>
	fetchBytes(url, maxBytes).pipe(Effect.flatMap((bytes) => parseJson(url, bytes)));

const verified = <A>(effect: Effect.Effect<A, ReleaseVerifyError>) =>
	effect.pipe(Effect.mapError((error) => failure("not_authorised", error.message)));

function validateSignedArtifactUrl(
	artifactUrl: string,
	allowedOrigin: string,
): Effect.Effect<URL, HostCallError> {
	return verified(validateReleaseArtifactUrl(artifactUrl, allowedOrigin));
}

const startedAtMs = (value: unknown) =>
	typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;

export function checkSignedRelease(
	source: ReleaseSource,
	currentVersion: string,
	cohort?: string,
): Effect.Effect<OfferedRelease | undefined, HostCallError> {
	return Effect.gen(function* () {
		const allowed = yield* validateSignedArtifactUrl(source.origin, source.origin);
		const feedUrl = new URL(
			`/channels/${encodeURIComponent(source.channel)}/feed.json`,
			allowed.origin,
		).href;
		yield* validateSignedArtifactUrl(feedUrl, allowed.origin);
		yield* validateSignedArtifactUrl(`${feedUrl}.sig`, allowed.origin);
		const [raw, signature] = yield* Effect.all(
			[
				fetchJson(feedUrl, MAX_RELEASE_JSON_BYTES),
				fetchBytes(`${feedUrl}.sig`, MAX_RELEASE_SIG_BYTES),
			],
			{ concurrency: 2 },
		);
		const feed = yield* verified(
			verifySignedReleaseFeed({
				feed: raw,
				signature,
				trustedPublicKeys: source.keys,
				expectedChannel: source.channel,
			}),
		);
		const manifestUrl = yield* validateSignedArtifactUrl(feed.current, allowed.origin);
		const envelope = yield* Schema.decodeUnknownEffect(SignedReleaseManifestEnvelopeSchema)(
			yield* fetchJson(manifestUrl.href, MAX_RELEASE_JSON_BYTES),
		).pipe(Effect.mapError((error) => failure("invalid", error.message)));
		const verifiedManifest = yield* verified(
			verifySignedReleaseManifest({
				manifest: envelope.manifest,
				signature: envelope.signature,
				trustedPublicKeys: source.keys,
				expectedChannel: source.channel,
				currentVersion,
			}),
		);
		const artifact = selectArtifactForTarget(verifiedManifest.manifest, releaseTargetForHost());
		if (artifact !== undefined) {
			yield* validateSignedArtifactUrl(artifact.url, allowed.origin);
		}
		const version = verifiedManifest.manifest.version;
		if (compareSemVer(version, currentVersion) <= 0) return undefined;
		if (cohort !== undefined) {
			// invariant(P2-19/updates): honour the staged rollout's start time and deterministic host cohort before offering an update the owner did not ask for.
			if ((yield* Clock.currentTimeMillis) < startedAtMs(feed.rollout.startedAt)) return undefined;
			const digest = sha256(
				new TextEncoder().encode(`hudson/rollout/v1:${cohort}:${source.channel}:${version}`),
			);
			if (((digest[0] ?? 0) * 256 + (digest[1] ?? 0)) % 100 >= feed.rollout.percent)
				return undefined;
		}
		return {
			origin: allowed.origin,
			version,
			feed,
			manifest: verifiedManifest.manifest,
			signature: envelope.signature,
			artifactUrl: artifact?.url,
		};
	});
}

function readSignedAdvisoryFeed(
	source: ReleaseSource,
	options?: ReadSignedAdvisoriesOptions,
): Effect.Effect<ReleaseAdvisoryFeed | undefined, HostCallError> {
	return Effect.gen(function* () {
		const allowed = yield* validateSignedArtifactUrl(source.origin, source.origin);
		const url = new URL("/advisories.json", allowed.origin).href;
		yield* validateSignedArtifactUrl(url, allowed.origin);
		yield* validateSignedArtifactUrl(`${url}.sig`, allowed.origin);
		const published = yield* fetchOptional(url, MAX_RELEASE_JSON_BYTES);
		if (published === undefined) return undefined;
		const signature = yield* fetchBytes(`${url}.sig`, MAX_RELEASE_SIG_BYTES);
		const nowMs = options?.nowMs ?? (yield* Clock.currentTimeMillis);
		return yield* verified(
			verifySignedAdvisoryFeed({
				advisories: yield* parseJson(url, published),
				signature,
				trustedPublicKeys: source.keys,
				nowMs,
				...(options?.maxAgeMs !== undefined ? { maxAgeMs: options.maxAgeMs } : {}),
				...(options?.lastSeenIssuedAtMs !== undefined
					? { lastSeenIssuedAtMs: options.lastSeenIssuedAtMs }
					: {}),
				...(options?.minSequence !== undefined ? { minSequence: options.minSequence } : {}),
			}),
		);
	});
}

export function readSignedAdvisories(
	source: ReleaseSource,
	options?: ReadSignedAdvisoriesOptions,
): Effect.Effect<readonly ReleaseAdvisory[], HostCallError> {
	return readSignedAdvisoryFeed(source, options).pipe(Effect.map((feed) => feed?.advisories ?? []));
}

export const installedRelease = (version: string): ReleaseAdvisory => ({
	kind: "package",
	name: "hudson",
	version,
});

export interface HostReleasesService {
	readonly check: () => Effect.Effect<Record<string, unknown>, HostCallError>;
	readonly matchAdvisories: (
		capabilities: readonly ReleaseAdvisory[],
	) => Effect.Effect<readonly ReleaseAdvisory[]>;
}

const ADVISORY_TTL_MS = 6 * 60 * 60 * 1000;
const ADVISORY_RETRY_MS = 5 * 60 * 1000;

export function makeHostReleases(options: {
	readonly version: string;
	readonly hostId: string;
	readonly source: ReleaseSource | undefined;
}): Effect.Effect<HostReleasesService> {
	return Effect.gen(function* () {
		const cached = yield* Ref.make<{
			readonly untilMs: number;
			readonly expiresAtMs?: number;
			readonly lastSeenIssuedAtMs?: number;
			readonly minSequence?: number;
			readonly items: readonly ReleaseAdvisory[];
		}>({ untilMs: 0, items: [] });
		const unconfigured = failure("unavailable", RELEASE_TRUST_MISSING);
		const advisories = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const prior = yield* Ref.get(cached);
			if (
				options.source === undefined ||
				(now < prior.untilMs && (prior.expiresAtMs === undefined || now < prior.expiresAtMs))
			) {
				return prior.items;
			}
			const fresh = yield* readSignedAdvisoryFeed(options.source, {
				nowMs: now,
				...(prior.lastSeenIssuedAtMs !== undefined
					? { lastSeenIssuedAtMs: prior.lastSeenIssuedAtMs }
					: {}),
				...(prior.minSequence !== undefined ? { minSequence: prior.minSequence } : {}),
			}).pipe(Effect.option);
			if (fresh._tag === "Some") {
				const feed = fresh.value;
				if (feed === undefined) {
					const next = {
						...prior,
						untilMs: now + ADVISORY_TTL_MS,
						items: [] as readonly ReleaseAdvisory[],
					};
					yield* Ref.set(cached, next);
					return next.items;
				}
				const issuedAtMs =
					feed.issuedAt !== undefined ? resolveInstantMs(feed.issuedAt) : prior.lastSeenIssuedAtMs;
				const expiresAtMs =
					feed.expiresAt !== undefined ? resolveInstantMs(feed.expiresAt) : undefined;
				const minSequence = feed.sequence ?? prior.minSequence;
				const next = {
					untilMs: now + ADVISORY_TTL_MS,
					...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
					...(issuedAtMs !== undefined ? { lastSeenIssuedAtMs: issuedAtMs } : {}),
					...(minSequence !== undefined ? { minSequence } : {}),
					items: feed.advisories,
				};
				yield* Ref.set(cached, next);
				return next.items;
			}
			const next = {
				...prior,
				untilMs: now + ADVISORY_RETRY_MS,
			};
			yield* Ref.set(cached, next);
			return next.items;
		});
		return {
			check: () =>
				options.source === undefined
					? Effect.fail(unconfigured)
					: checkSignedRelease(options.source, options.version, options.hostId).pipe(
							Effect.map((offered) => ({
								updateAvailable: offered !== undefined,
								currentVersion: options.version,
								channel: options.source?.channel,
								...(offered
									? {
											latestVersion: offered.version,
											...(offered.artifactUrl ? { artifactUrl: offered.artifactUrl } : {}),
										}
									: {}),
							})),
						),
			matchAdvisories: (capabilities) =>
				advisories.pipe(
					Effect.map((items) =>
						matchAdvisories(items, [
							...capabilities.filter((item) => item.kind !== "package"),
							installedRelease(options.version),
						]),
					),
				),
		};
	});
}

import {
	decodeCbor,
	openInboundPayloadEffect,
	sealInboundPayloadEffect,
} from "@hudson/events/wire";
import { canonicalBytes } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	constantTimeEqual,
	hexEncode,
	hmacSha256,
	sha256,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type CarrierFetch, resolveTelegramMediaUrl, resolveWhatsAppMediaUrl } from "./adapters.ts";
import type { GatewayAttachment } from "./algebra.ts";
import type { StagedAttachmentRef } from "./delivery.ts";
import { ChannelError, encodeUlidAt } from "./profiles.ts";

export const CHANNEL_MEDIA_MAX_BYTES = 25 * 1024 * 1024;
export const CHANNEL_MEDIA_TICKET_MAX_LIFETIME_MS = 300_000;
export const CHANNEL_MEDIA_DOWNLOAD_TIMEOUT_MS = 120_000;
const CHANNEL_MEDIA_MAX_REDIRECTS = 5;
export const CHANNEL_MEDIA_TICKET_DOMAIN = "hudson/channel-media/v1" as const;

const HASH_PATTERN = /^[0-9a-f]{64}$/u;
const TICKET_SIG_PATTERN = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;
const utf8Encoder = new TextEncoder();

interface MediaHostPolicy {
	readonly hosts: readonly string[];
	readonly credentialOrigin?: string;
	readonly credentialOrigins?: readonly string[];
}

const CHANNEL_MEDIA_POLICIES: Readonly<Record<string, MediaHostPolicy>> = {
	telegram: { hosts: ["api.telegram.org"] },
	slack: {
		hosts: ["files.slack.com", "slack-files.com"],
		credentialOrigin: "https://files.slack.com",
	},
	discord: { hosts: ["cdn.discordapp.com", "media.discordapp.net"] },
	whatsapp: {
		hosts: ["graph.facebook.com", "fbcdn.net", "fbsbx.com", "lookaside.fbsbx.com"],
		credentialOrigin: "https://graph.facebook.com",
		credentialOrigins: ["https://graph.facebook.com", "https://lookaside.fbsbx.com"],
	},
	github: {
		hosts: ["github.com", "githubusercontent.com"],
		credentialOrigin: "https://github.com",
	},
	linq: { hosts: ["cdn.linqapp.com"] },
};

function parseIpv4(address: string): readonly [number, number, number, number] | null {
	const parts = address.split(".");
	if (parts.length !== 4) return null;
	const nums: number[] = [];
	for (const part of parts) {
		if (!/^(?:0|[1-9]\d{0,2})$/u.test(part)) return null;
		const n = Number(part);
		if (n < 0 || n > 255) return null;
		nums.push(n);
	}
	return [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0, nums[3] ?? 0];
}

function isPublicIpv4(octets: readonly [number, number, number, number]): boolean {
	const [a, b, c] = octets;
	if (a === 0) return false;
	if (a === 10) return false;
	if (a === 100 && b >= 64 && b <= 127) return false;
	if (a === 127) return false;
	if (a === 169 && b === 254) return false;
	if (a === 172 && b >= 16 && b <= 31) return false;
	if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
	if (a === 192 && b === 88 && c === 99) return false;
	if (a === 192 && b === 168) return false;
	if (a === 198 && (b === 18 || b === 19)) return false;
	if (a === 198 && b === 51 && c === 100) return false;
	if (a === 203 && b === 0 && c === 113) return false;
	if (a >= 224) return false;
	return true;
}

function parseIpv6Bytes(raw: string): Uint8Array | null {
	const cleaned = raw.replace(/^\[|\]$/gu, "").toLowerCase();
	if (!cleaned.includes(":")) return null;
	const halves = cleaned.split("::");
	if (halves.length > 2) return null;
	const parseGroupList = (segment: string): number[] | null => {
		if (!segment) return [];
		const parts = segment.split(":");
		const words: number[] = [];
		for (let i = 0; i < parts.length; i++) {
			const part = parts[i] ?? "";
			if (part.includes(".")) {
				if (i !== parts.length - 1) return null;
				const v4 = parseIpv4(part);
				if (!v4) return null;
				words.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
			} else {
				if (!/^[0-9a-f]{1,4}$/u.test(part)) return null;
				words.push(Number.parseInt(part, 16));
			}
		}
		return words;
	};
	const left = parseGroupList(halves[0] ?? "");
	const right = halves.length === 2 ? parseGroupList(halves[1] ?? "") : [];
	if (!left || !right) return null;
	const totalWords = left.length + right.length;
	if (halves.length === 1 && totalWords !== 8) return null;
	if (halves.length === 2 && totalWords >= 8) return null;
	const zeros = halves.length === 2 ? 8 - totalWords : 0;
	const words = [...left, ...new Array<number>(zeros).fill(0), ...right];
	const out = new Uint8Array(16);
	for (let i = 0; i < 8; i++) {
		const w = words[i] ?? 0;
		out[i * 2] = (w >>> 8) & 0xff;
		out[i * 2 + 1] = w & 0xff;
	}
	return out;
}

function isIpLiteral(hostname: string): boolean {
	const bare = hostname.replace(/^\[|\]$/gu, "");
	return parseIpv4(bare) !== null || parseIpv6Bytes(bare) !== null;
}

export function isPublicUnicastAddress(address: string, family: number): boolean {
	if (family === 4) {
		const v4 = parseIpv4(address);
		return v4 !== null && isPublicIpv4(v4);
	}
	if (family === 6) {
		const bytes = parseIpv6Bytes(address);
		if (!bytes) return false;
		// invariant(AD-32): only global unicast 2000::/3 excluding 2001:db8::/32, 6to4 2002::/16, and Teredo 2001:0000::/32 is allowed
		const first = bytes[0] ?? 0;
		const second = bytes[1] ?? 0;
		const third = bytes[2] ?? 0;
		const fourth = bytes[3] ?? 0;
		if ((first & 0xe0) !== 0x20) return false;
		if (first === 0x20 && second === 0x02) return false;
		if (first === 0x20 && second === 0x01 && third === 0x00 && fourth === 0x00) return false;
		if (first === 0x20 && second === 0x01 && third === 0x0d && fourth === 0xb8) return false;
		return true;
	}
	return false;
}

function validateMediaLocator(
	url: URL,
	hosts: readonly string[],
): Effect.Effect<void, ChannelError> {
	const hostname = url.hostname.toLowerCase();
	if (
		url.protocol !== "https:" ||
		url.username !== "" ||
		url.password !== "" ||
		url.port !== "" ||
		isIpLiteral(hostname) ||
		!hosts.some((host) => hostname === host || hostname.endsWith(`.${host}`))
	) {
		return Effect.fail(
			new ChannelError({
				code: "invalid_media_origin",
				message: `Unsupported channel media origin: ${url.origin}`,
			}),
		);
	}
	return Effect.void;
}

function bytesMatch(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
	if (bytes.length < offset + expected.length) return false;
	for (let i = 0; i < expected.length; i++) {
		if (bytes[offset + i] !== expected[i]) return false;
	}
	return true;
}

export function sniffMediaMimeType(bytes: Uint8Array): string {
	if (bytesMatch(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
	if (bytesMatch(bytes, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
	if (
		bytesMatch(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
		bytesMatch(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
	) {
		return "image/gif";
	}
	if (
		bytesMatch(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
		bytesMatch(bytes, 8, [0x57, 0x45, 0x42, 0x50])
	) {
		return "image/webp";
	}
	if (bytesMatch(bytes, 0, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf";
	if (bytesMatch(bytes, 0, [0x4f, 0x67, 0x67, 0x53])) return "audio/ogg";
	if (
		bytesMatch(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
		bytesMatch(bytes, 8, [0x57, 0x41, 0x56, 0x45])
	) {
		return "audio/wav";
	}
	if (
		bytesMatch(bytes, 0, [0x49, 0x44, 0x33]) ||
		(bytes.length >= 2 && bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0)
	) {
		return "audio/mpeg";
	}
	if (bytesMatch(bytes, 4, [0x66, 0x74, 0x79, 0x70])) {
		if (bytesMatch(bytes, 8, [0x4d, 0x34, 0x41, 0x20])) return "audio/mp4";
		return "video/mp4";
	}
	if (bytesMatch(bytes, 0, [0x1a, 0x45, 0xdf, 0xa3])) return "video/webm";
	if (bytesMatch(bytes, 0, [0x50, 0x4b, 0x03, 0x04])) return "application/zip";
	return "application/octet-stream";
}

export function mediaObjectKey(accountId: string, hash: string): string {
	return `att/${accountId}/${hash}`;
}

interface ChannelMediaTicketSigner {
	readonly objectHash: (key: string) => Effect.Effect<string, ChannelError>;
	readonly mint: (params: {
		readonly origin: string;
		readonly hash: string;
		readonly expiresAt: number;
	}) => Effect.Effect<string, ChannelError>;
	readonly verify: (params: {
		readonly hash: string;
		readonly query: URLSearchParams;
	}) => Effect.Effect<string | null, ChannelError>;
}

export function makeChannelMediaTicketSigner(
	accountId: string,
	secret: string,
): Effect.Effect<ChannelMediaTicketSigner, ChannelError> {
	const secretBytes = toOwnedBytes(utf8Encoder.encode(secret));
	if (secretBytes.length < 32) {
		return Effect.fail(
			new ChannelError({
				code: "invalid_ticket",
				message: "Channel media signing secret must be at least 32 bytes",
			}),
		);
	}
	const computeMac = (hash: string, expiresAt: number) =>
		hmacSha256(
			secretBytes,
			canonicalBytes([CHANNEL_MEDIA_TICKET_DOMAIN, accountId, hash, expiresAt]),
		);

	return Effect.succeed({
		objectHash: (key: string) => {
			const hash = key.slice(-64);
			if (!HASH_PATTERN.test(hash) || key !== mediaObjectKey(accountId, hash)) {
				return Effect.fail(
					new ChannelError({
						code: "invalid_ticket",
						message: "Invalid account channel media object key",
					}),
				);
			}
			return Effect.succeed(hash);
		},
		mint: (params) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				if (
					!HASH_PATTERN.test(params.hash) ||
					!Number.isSafeInteger(params.expiresAt) ||
					params.expiresAt <= now ||
					params.expiresAt > now + CHANNEL_MEDIA_TICKET_MAX_LIFETIME_MS
				) {
					return yield* Effect.fail(
						new ChannelError({
							code: "invalid_ticket",
							message: "Invalid channel media ticket grant parameters",
						}),
					);
				}
				const mac = computeMac(params.hash, params.expiresAt);
				const url = new URL(
					`/v1/accounts/${accountId}/channels/media/${params.hash}`,
					params.origin,
				);
				url.searchParams.set("expires", String(params.expiresAt));
				url.searchParams.set("ticket", base64UrlEncode(mac));
				return url.href;
			}),
		verify: (params) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const rawExpires = params.query.get("expires") ?? "";
				const expiresAt = Number(rawExpires);
				const ticket = params.query.get("ticket") ?? "";
				if (
					!HASH_PATTERN.test(params.hash) ||
					!Number.isSafeInteger(expiresAt) ||
					String(expiresAt) !== rawExpires ||
					expiresAt <= now ||
					expiresAt > now + CHANNEL_MEDIA_TICKET_MAX_LIFETIME_MS ||
					!TICKET_SIG_PATTERN.test(ticket) ||
					params.query.getAll("expires").length !== 1 ||
					params.query.getAll("ticket").length !== 1
				) {
					return null;
				}
				const expected = computeMac(params.hash, expiresAt);
				let decoded: Uint8Array<ArrayBuffer>;
				try {
					decoded = base64UrlDecode(ticket);
				} catch {
					return null;
				}
				// invariant(AD-32): constant-time HMAC-SHA256 verification prevents timing oracle on media tickets
				return constantTimeEqual(expected, decoded) ? mediaObjectKey(accountId, params.hash) : null;
			}),
	});
}

interface EdgeMediaTransport {
	readonly resolve: (
		hostname: string,
	) => Effect.Effect<
		readonly { readonly address: string; readonly family: number }[],
		ChannelError
	>;
	readonly fetch: (params: {
		readonly url: URL;
		readonly address: string;
		readonly headers: Headers;
	}) => Effect.Effect<Response, ChannelError>;
}

interface EdgeMediaObjectStore {
	readonly put: (
		key: string,
		sealedBytes: Uint8Array<ArrayBuffer>,
	) => Effect.Effect<void, ChannelError>;
	readonly get: (key: string) => Effect.Effect<Uint8Array<ArrayBuffer> | null, ChannelError>;
}

function readResponseWithCap(
	response: Response,
	maxBytes: number,
): Effect.Effect<Uint8Array<ArrayBuffer>, ChannelError> {
	return Effect.tryPromise({
		try: async (signal) => {
			const contentLength = response.headers.get("content-length");
			const encoding = response.headers.get("content-encoding")?.toLowerCase();
			if (
				contentLength !== null &&
				(!/^\d+$/u.test(contentLength) || Number(contentLength) > maxBytes)
			) {
				await response.body?.cancel();
				throw new ChannelError({
					code: "media_too_large",
					message: `Channel media exceeds ${maxBytes}-byte limit`,
				});
			}
			let stream = response.body;
			if (stream && encoding && encoding !== "identity") {
				if (encoding !== "gzip" && encoding !== "deflate" && encoding !== "br") {
					await stream.cancel();
					throw new ChannelError({
						code: "invalid_packet",
						message: `Unsupported channel media content-encoding: ${encoding}`,
					});
				}
				stream = stream.pipeThrough(
					new DecompressionStream(encoding as ConstructorParameters<typeof DecompressionStream>[0]),
				);
			}
			if (!stream) return new Uint8Array(new ArrayBuffer(0));
			const reader = stream.getReader();
			const abandon = () => {
				reader.cancel().catch(() => undefined);
			};
			signal.addEventListener("abort", abandon, { once: true });
			const chunks: Uint8Array[] = [];
			let total = 0;
			try {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) break;
					total += value.byteLength;
					// invariant(AD-32): enforce 25 MiB cap on decompressed bytes to block decompression bombs
					if (total > maxBytes) {
						await reader.cancel();
						throw new ChannelError({
							code: "media_too_large",
							message: `Decompressed channel media exceeds ${maxBytes}-byte limit`,
						});
					}
					chunks.push(value);
				}
			} finally {
				signal.removeEventListener("abort", abandon);
				reader.releaseLock();
			}
			const out = new Uint8Array(new ArrayBuffer(total));
			let offset = 0;
			for (const chunk of chunks) {
				out.set(chunk, offset);
				offset += chunk.byteLength;
			}
			return out;
		},
		catch: (error) =>
			error instanceof ChannelError
				? error
				: new ChannelError({
						code: "carrier_transport",
						message: error instanceof Error ? error.message : "Failed reading channel media",
					}),
	});
}

function downloadChannelMedia(params: {
	readonly url: URL;
	readonly platform: string;
	readonly credentials: Readonly<Record<string, string>>;
	readonly transport: EdgeMediaTransport;
	readonly maxBytes?: number;
}): Effect.Effect<Uint8Array<ArrayBuffer>, ChannelError> {
	const maxBytes = params.maxBytes ?? CHANNEL_MEDIA_MAX_BYTES;
	return Effect.gen(function* () {
		const mediaPlatform =
			params.platform === "imessage" && params.credentials.provider === "linq"
				? "linq"
				: params.platform;
		const policy = Object.hasOwn(CHANNEL_MEDIA_POLICIES, mediaPlatform)
			? CHANNEL_MEDIA_POLICIES[mediaPlatform]
			: undefined;
		if (!policy) {
			return yield* Effect.fail(
				new ChannelError({
					code: "unsupported_platform",
					message: `Unsupported channel media platform: ${mediaPlatform}`,
				}),
			);
		}
		let currentUrl = params.url;
		for (let redirects = 0; ; redirects++) {
			// invariant(AD-32): revalidate allow-listed host, DNS public unicast IPs, and credential origin on every redirect hop
			yield* validateMediaLocator(currentUrl, policy.hosts);
			const addresses = yield* params.transport.resolve(currentUrl.hostname);
			const first = addresses[0];
			if (!first || addresses.some((addr) => !isPublicUnicastAddress(addr.address, addr.family))) {
				return yield* Effect.fail(
					new ChannelError({
						code: "media_ssrf_blocked",
						message: `Channel media host ${currentUrl.hostname} resolved to non-public IP`,
					}),
				);
			}
			const headers = new Headers();
			const token =
				params.platform === "slack" ? params.credentials.botToken : params.credentials.accessToken;
			const allowedCredOrigins =
				policy.credentialOrigins ?? (policy.credentialOrigin ? [policy.credentialOrigin] : []);
			if (token && allowedCredOrigins.includes(currentUrl.origin)) {
				headers.set("authorization", `Bearer ${token}`);
			}
			const response = yield* params.transport.fetch({
				url: currentUrl,
				address: first.address,
				headers,
			});
			if ([301, 302, 303, 307, 308].includes(response.status)) {
				yield* Effect.promise(() => response.body?.cancel() ?? Promise.resolve());
				const location = response.headers.get("location");
				if (!location || redirects >= CHANNEL_MEDIA_MAX_REDIRECTS) {
					return yield* Effect.fail(
						new ChannelError({
							code: "media_redirect_limit",
							message: "Channel media redirect limit exceeded",
						}),
					);
				}
				currentUrl = new URL(location, currentUrl);
				continue;
			}
			if (!response.ok) {
				yield* Effect.promise(() => response.body?.cancel() ?? Promise.resolve());
				return yield* Effect.fail(
					new ChannelError({
						code: "carrier_transport",
						message: `Channel media request failed (${response.status})`,
					}),
				);
			}
			return yield* readResponseWithCap(response, maxBytes);
		}
	}).pipe(
		// invariant(AD-32): one deadline spans every redirect hop and the body read, so a carrier that stalls mid-stream fails the staging retryably and the hung request is cancelled
		Effect.timeoutOrElse({
			duration: CHANNEL_MEDIA_DOWNLOAD_TIMEOUT_MS,
			orElse: () =>
				Effect.fail(
					new ChannelError({
						code: "carrier_transport",
						message: `Channel media download timed out after ${CHANNEL_MEDIA_DOWNLOAD_TIMEOUT_MS} ms`,
						platform: params.platform,
					}),
				),
		}),
	);
}

interface ChannelMediaService {
	readonly stageInbound: (params: {
		readonly bindingPlatform: string;
		readonly credentials: Readonly<Record<string, string>>;
		readonly attachments: readonly GatewayAttachment[];
	}) => Effect.Effect<readonly StagedAttachmentRef[], ChannelError>;
	readonly openStaged: (params: {
		readonly ref: Pick<StagedAttachmentRef, "r2Key" | "sha256">;
		readonly resolveInboundKey: (
			epoch: number,
		) => Effect.Effect<CryptoKeyPair | CryptoKey | Uint8Array, ChannelError>;
	}) => Effect.Effect<Uint8Array<ArrayBuffer>, ChannelError>;
	readonly mintTicketUrl: (params: {
		readonly origin: string;
		readonly ref: Pick<StagedAttachmentRef, "r2Key" | "sha256">;
		readonly ttlMs?: number;
	}) => Effect.Effect<string, ChannelError>;
	readonly verifyTicket: (params: {
		readonly hash: string;
		readonly query: URLSearchParams;
	}) => Effect.Effect<string | null, ChannelError>;
}

type CarrierMediaLocatorResolver = (params: {
	readonly platform: string;
	readonly credentials: Readonly<Record<string, string>>;
	readonly attachment: GatewayAttachment;
}) => Effect.Effect<
	{ readonly url: string; readonly headers?: Readonly<Record<string, string>> } | null,
	ChannelError
>;

export function makeCarrierMediaLocatorResolver(options?: {
	readonly fetch?: CarrierFetch;
	readonly telegramApiBaseUrl?: string;
	readonly whatsappApiBaseUrl?: string;
}): CarrierMediaLocatorResolver {
	return (params) => {
		const fileId = params.attachment.fetchMetadata?.fileId;
		if (params.platform === "telegram" && fileId) {
			const botToken = params.credentials.botToken ?? "";
			if (!botToken) {
				return Effect.fail(
					new ChannelError({
						code: "invalid_media_origin",
						message: "Telegram media resolution requires botToken",
						platform: "telegram",
					}),
				);
			}
			return resolveTelegramMediaUrl({
				botToken,
				fileId,
				...(options?.fetch ? { fetch: options.fetch } : {}),
				...(options?.telegramApiBaseUrl ? { apiBaseUrl: options.telegramApiBaseUrl } : {}),
			}).pipe(
				Effect.mapError(
					(error) =>
						new ChannelError({
							code: "carrier_transport",
							message: error.message,
							platform: "telegram",
						}),
				),
			);
		}

		const mediaId = params.attachment.fetchMetadata?.mediaId;
		if (params.platform === "whatsapp" && mediaId) {
			const accessToken = params.credentials.accessToken ?? "";
			if (!accessToken) {
				return Effect.fail(
					new ChannelError({
						code: "invalid_media_origin",
						message: "WhatsApp media resolution requires accessToken",
						platform: "whatsapp",
					}),
				);
			}
			return resolveWhatsAppMediaUrl({
				accessToken,
				mediaId,
				...(options?.fetch ? { fetch: options.fetch } : {}),
				...(options?.whatsappApiBaseUrl ? { apiBaseUrl: options.whatsappApiBaseUrl } : {}),
			}).pipe(
				Effect.mapError(
					(error) =>
						new ChannelError({
							code: "carrier_transport",
							message: error.message,
							platform: "whatsapp",
						}),
				),
			);
		}

		return Effect.succeed(null);
	};
}

interface ChannelMediaConfig {
	readonly accountId: string;
	readonly ticketSecret: string;
	readonly objects: EdgeMediaObjectStore;
	readonly transport: EdgeMediaTransport;
	readonly resolveMediaLocator?: CarrierMediaLocatorResolver;
	readonly inboundPublicKey: () => Effect.Effect<
		{ readonly key: CryptoKey | Uint8Array; readonly epoch: number },
		ChannelError
	>;
}

export function makeChannelMedia(
	config: ChannelMediaConfig,
): Effect.Effect<ChannelMediaService, ChannelError> {
	return Effect.gen(function* () {
		const signer = yield* makeChannelMediaTicketSigner(config.accountId, config.ticketSecret);

		const stageInbound: ChannelMediaService["stageInbound"] = (params) =>
			Effect.gen(function* () {
				if (params.attachments.length === 0) return [];
				const inboundKey = yield* config.inboundPublicKey();
				const now = yield* Clock.currentTimeMillis;
				const refs: StagedAttachmentRef[] = [];

				for (const [idx, item] of params.attachments.entries()) {
					if (item.size !== undefined && item.size > CHANNEL_MEDIA_MAX_BYTES) {
						return yield* Effect.fail(
							new ChannelError({
								code: "media_too_large",
								message: "Channel media declared size exceeds 25 MiB limit",
							}),
						);
					}
					let rawBytes: Uint8Array<ArrayBuffer>;
					if (item.data) {
						if (item.data.byteLength > CHANNEL_MEDIA_MAX_BYTES) {
							return yield* Effect.fail(
								new ChannelError({
									code: "media_too_large",
									message: "Inline channel media exceeds 25 MiB limit",
								}),
							);
						}
						rawBytes = toOwnedBytes(item.data);
					} else if (item.url) {
						rawBytes = yield* downloadChannelMedia({
							url: new URL(item.url),
							platform: params.bindingPlatform,
							credentials: params.credentials,
							transport: config.transport,
						});
					} else {
						let resolvedUrl: string | null = null;
						if (config.resolveMediaLocator) {
							const located = yield* config.resolveMediaLocator({
								platform: params.bindingPlatform,
								credentials: params.credentials,
								attachment: item,
							});
							resolvedUrl = located?.url ?? null;
						} else if (
							params.bindingPlatform === "telegram" &&
							item.fetchMetadata?.fileId &&
							params.credentials.botToken
						) {
							const metaBytes = yield* downloadChannelMedia({
								url: new URL(
									`https://api.telegram.org/bot${params.credentials.botToken}/getFile?file_id=${encodeURIComponent(item.fetchMetadata.fileId)}`,
								),
								platform: "telegram",
								credentials: params.credentials,
								transport: config.transport,
								maxBytes: 64 * 1024,
							});
							const meta = JSON.parse(new TextDecoder().decode(metaBytes)) as {
								readonly ok?: boolean;
								readonly result?: { readonly file_path?: string };
							};
							if (meta.ok !== false && meta.result?.file_path) {
								const cleaned = meta.result.file_path.replace(/^\/+/u, "");
								resolvedUrl = `https://api.telegram.org/file/bot${params.credentials.botToken}/${cleaned}`;
							}
						} else if (
							params.bindingPlatform === "whatsapp" &&
							item.fetchMetadata?.mediaId &&
							params.credentials.accessToken
						) {
							const metaBytes = yield* downloadChannelMedia({
								url: new URL(
									`https://graph.facebook.com/v21.0/${encodeURIComponent(item.fetchMetadata.mediaId)}`,
								),
								platform: "whatsapp",
								credentials: params.credentials,
								transport: config.transport,
								maxBytes: 64 * 1024,
							});
							const meta = JSON.parse(new TextDecoder().decode(metaBytes)) as {
								readonly url?: string;
							};
							if (meta.url) {
								resolvedUrl = meta.url;
							}
						}
						if (!resolvedUrl) {
							return yield* Effect.fail(
								new ChannelError({
									code: "invalid_media_origin",
									message: "Channel attachment has no downloadable media location",
								}),
							);
						}
						rawBytes = yield* downloadChannelMedia({
							url: new URL(resolvedUrl),
							platform: params.bindingPlatform,
							credentials: params.credentials,
							transport: config.transport,
						});
					}

					const mimeType = sniffMediaMimeType(rawBytes);
					const hash = hexEncode(sha256(rawBytes));
					const r2Key = mediaObjectKey(config.accountId, hash);
					const isVoice =
						mimeType.startsWith("audio/") &&
						(item.kind === "voice" || item.fetchMetadata?.voice === "true");
					const kind: StagedAttachmentRef["kind"] = isVoice
						? "voice"
						: mimeType.startsWith("audio/")
							? "audio"
							: mimeType.startsWith("image/")
								? "image"
								: mimeType.startsWith("video/")
									? "video"
									: "file";

					const sealed = yield* sealInboundPayloadEffect({
						recipientPublicKey: inboundKey.key,
						context: { accountId: config.accountId, sourceId: r2Key },
						epoch: inboundKey.epoch,
						body: rawBytes,
					}).pipe(
						Effect.ensuring(
							Effect.sync(() => {
								rawBytes.fill(0);
							}),
						),
						Effect.mapError(
							(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
						),
					);

					yield* config.objects.put(r2Key, sealed);
					refs.push({
						attachmentId: `cat_${encodeUlidAt(now + idx)}`,
						kind,
						mimeType,
						bytes: rawBytes.byteLength,
						sha256: hash,
						r2Key,
						...(item.name ? { name: item.name } : {}),
						...(kind === "voice" ? { transcript: { pending: true as const } } : {}),
					});
				}
				return refs;
			});

		const openStaged: ChannelMediaService["openStaged"] = (params) =>
			Effect.gen(function* () {
				const expectedKey = mediaObjectKey(config.accountId, params.ref.sha256);
				if (params.ref.r2Key !== expectedKey) {
					return yield* Effect.fail(
						new ChannelError({
							code: "invalid_media_origin",
							message: "Wrong channel media account key",
						}),
					);
				}
				const sealed = yield* config.objects.get(params.ref.r2Key);
				if (!sealed) {
					return yield* Effect.fail(
						new ChannelError({
							code: "invalid_media_origin",
							message: `Missing channel media object ${params.ref.r2Key}`,
						}),
					);
				}
				const header = yield* Effect.try({
					try: () => decodeCbor(sealed) as { readonly epoch?: unknown },
					catch: () =>
						new ChannelError({
							code: "crypto_failed",
							message: "Invalid sealed channel media envelope",
						}),
				});
				// invariant(AD-32): read actual HPKE key epoch from the sealed envelope so key rotation opens cleanly
				if (
					typeof header?.epoch !== "number" ||
					!Number.isSafeInteger(header.epoch) ||
					header.epoch < 0
				) {
					return yield* Effect.fail(
						new ChannelError({
							code: "crypto_failed",
							message: "Sealed channel media envelope missing valid key epoch",
						}),
					);
				}
				const key = yield* params.resolveInboundKey(header.epoch);
				const plain = yield* openInboundPayloadEffect({
					recipientKey: key,
					context: { accountId: config.accountId, sourceId: params.ref.r2Key },
					sealed,
				}).pipe(
					Effect.mapError(
						(error) => new ChannelError({ code: "crypto_failed", message: error.message }),
					),
				);
				if (hexEncode(sha256(plain)) !== params.ref.sha256) {
					return yield* Effect.fail(
						new ChannelError({
							code: "media_digest_mismatch",
							message: "Channel media SHA-256 digest mismatch",
						}),
					);
				}
				return plain;
			});

		const mintTicketUrl: ChannelMediaService["mintTicketUrl"] = (params) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;
				const hash = yield* signer.objectHash(params.ref.r2Key);
				if (hash !== params.ref.sha256) {
					return yield* Effect.fail(
						new ChannelError({
							code: "invalid_ticket",
							message: "Channel media reference hash mismatch",
						}),
					);
				}
				const ttl = params.ttlMs ?? CHANNEL_MEDIA_TICKET_MAX_LIFETIME_MS;
				return yield* signer.mint({
					origin: params.origin,
					hash,
					expiresAt: now + ttl,
				});
			});

		const verifyTicket: ChannelMediaService["verifyTicket"] = (params) => signer.verify(params);

		return {
			stageInbound,
			openStaged,
			mintTicketUrl,
			verifyTicket,
		};
	});
}

export function makeInMemoryMediaObjectStore(): EdgeMediaObjectStore {
	const store = new Map<string, Uint8Array<ArrayBuffer>>();
	return {
		put: (key, bytes) =>
			Effect.sync(() => {
				store.set(key, toOwnedBytes(bytes));
			}),
		get: (key) =>
			Effect.sync(() => {
				const found = store.get(key);
				return found ? toOwnedBytes(found) : null;
			}),
	};
}

import {
	base64UrlDecode,
	base64UrlEncode,
	concatBytes,
	hkdfSha256,
	p256Sign,
	randomBytes,
	sha256,
	signES256Bytes,
	toOwnedBytes,
} from "@hudson/protocol/crypto";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { type HubError, hubError } from "./errors.ts";
import {
	type PushEndpointPolicy,
	type PushTransportPayload,
	type PushTransportPort,
	validateWebPushEndpoint,
} from "./push.ts";

interface WebPushProviderConfig {
	readonly vapidPublicKey: string;
	readonly vapidPrivateKey: string;
	readonly subject: string;
}

interface ApnsProviderConfig {
	readonly teamId: string;
	readonly keyId: string;
	readonly privateKeyPem: string;
	readonly topic: string;
	readonly origin?: string;
}

interface FcmProviderConfig {
	readonly projectId: string;
	readonly clientEmail: string;
	readonly privateKeyPem: string;
	readonly tokenUri?: string;
	readonly origin?: string;
}

export interface PushProviderConfig {
	readonly webPush?: WebPushProviderConfig;
	readonly apns?: ApnsProviderConfig;
	readonly fcm?: FcmProviderConfig;
	readonly endpointPolicy?: PushEndpointPolicy;
	readonly fetch?: (request: Request) => Promise<Response>;
}

interface PushSendOutcome {
	readonly status: number;
	readonly disabled?: boolean;
}

const RECORD_SIZE = 4096;
const WEB_PUSH_MAX_PLAINTEXT = 3_993;
const APNS_MAX_PAYLOAD = 4_096;
const FCM_MAX_DATA = 4_000;
const APNS_TOKEN_TTL_MS = 50 * 60_000;
const VAPID_TTL_SECONDS = 12 * 3600;
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const DEFAULT_APNS_ORIGIN = "https://api.push.apple.com";
const DEFAULT_FCM_ORIGIN = "https://fcm.googleapis.com";
const DEFAULT_FCM_TOKEN_URI = "https://oauth2.googleapis.com/token";
const encoder = new TextEncoder();

const webPushUrgency = { urgent: "high", normal: "normal", low: "low" } as const;

function jsonSegment(value: unknown): string {
	return base64UrlEncode(encoder.encode(JSON.stringify(value)));
}

function pemBody(pem: string): Uint8Array<ArrayBuffer> {
	const base64 = pem
		.replace(/-----BEGIN [^-]+-----/u, "")
		.replace(/-----END [^-]+-----/u, "")
		.replace(/\s+/gu, "");
	return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

function providerFailure(transport: string, cause: unknown): HubError {
	return hubError(
		"unavailable",
		503,
		`${transport} provider request failed: ${cause instanceof Error ? cause.message : String(cause)}`,
	);
}

function notConfigured(transport: string): HubError {
	return hubError("unavailable", 503, `${transport} push provider is not configured`);
}

function shortTag(tag: string, max: number): string {
	return encoder.encode(tag).byteLength <= max && /^[A-Za-z0-9_-]+$/u.test(tag)
		? tag
		: base64UrlEncode(sha256(encoder.encode(tag))).slice(0, max);
}

function presentation(payload: PushTransportPayload, includeSealed: boolean) {
	return {
		v: 1,
		id: payload.notificationId,
		title: payload.title,
		body: payload.body,
		badge: payload.badge,
		...(payload.collapseTag !== undefined ? { tag: payload.collapseTag } : {}),
		...(payload.threadId !== undefined ? { threadId: payload.threadId } : {}),
		...(includeSealed && payload.sealedBase64Url !== undefined && payload.wrap !== undefined
			? { sealed: payload.sealedBase64Url, wrap: payload.wrap }
			: {}),
	};
}

function fitting<T>(build: (includeSealed: boolean) => T, limit: number): string {
	const full = JSON.stringify(build(true));
	return encoder.encode(full).byteLength <= limit ? full : JSON.stringify(build(false));
}

function ecdhSharedSecret(
	privateKey: CryptoKey,
	publicKey: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> {
	return crypto.subtle
		.importKey("raw", publicKey, { name: "ECDH", namedCurve: "P-256" }, false, [])
		.then((peer) => crypto.subtle.deriveBits({ name: "ECDH", public: peer }, privateKey, 256))
		.then((bits) => new Uint8Array(bits));
}

async function encryptWebPushPayload(
	plaintext: Uint8Array,
	userAgentPublicKey: Uint8Array<ArrayBuffer>,
	authSecret: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
	const ephemeral = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
		"deriveBits",
	])) as CryptoKeyPair;
	const serverPublic = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
	const shared = await ecdhSharedSecret(ephemeral.privateKey, userAgentPublicKey);
	const keyInfo = concatBytes(encoder.encode("WebPush: info\0"), userAgentPublicKey, serverPublic);
	const ikm = hkdfSha256(shared, authSecret, keyInfo, 32);
	const salt = randomBytes(16);
	const cek = hkdfSha256(ikm, salt, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
	const nonce = hkdfSha256(ikm, salt, encoder.encode("Content-Encoding: nonce\0"), 12);
	const key = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
	const record = concatBytes(plaintext, Uint8Array.of(0x02));
	const ciphertext = new Uint8Array(
		await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, record),
	);
	const header = new Uint8Array(16 + 4 + 1 + serverPublic.byteLength);
	header.set(salt, 0);
	new DataView(header.buffer).setUint32(16, RECORD_SIZE);
	header[20] = serverPublic.byteLength;
	header.set(serverPublic, 21);
	return concatBytes(header, ciphertext);
}

function vapidAuthorization(
	config: WebPushProviderConfig,
	endpoint: string,
	nowMs: number,
): string {
	const signingInput = `${jsonSegment({ typ: "JWT", alg: "ES256" })}.${jsonSegment({
		aud: new URL(endpoint).origin,
		exp: Math.floor(nowMs / 1000) + VAPID_TTL_SECONDS,
		sub: config.subject,
	})}`;
	const signature = p256Sign(base64UrlDecode(config.vapidPrivateKey), encoder.encode(signingInput));
	return `vapid t=${signingInput}.${base64UrlEncode(signature)}, k=${config.vapidPublicKey}`;
}

export function makePushTransports(config: PushProviderConfig): PushTransportPort {
	const fetchPort = config.fetch ?? ((request: Request) => globalThis.fetch(request));
	let apnsToken: { readonly jwt: string; readonly issuedAt: number } | undefined;
	let apnsKey: Promise<CryptoKey> | undefined;
	let fcmToken: { readonly accessToken: string; readonly expiresAt: number } | undefined;
	let fcmKey: Promise<CryptoKey> | undefined;

	const request = (transport: string, input: Request) =>
		Effect.tryPromise({
			try: () => fetchPort(input),
			catch: (cause) => providerFailure(transport, cause),
		});

	const sendWebPush = (payload: PushTransportPayload): Effect.Effect<PushSendOutcome, HubError> =>
		Effect.gen(function* () {
			const provider = config.webPush;
			if (!provider) return yield* Effect.fail(notConfigured("WebPush"));
			const endpointCheck = yield* validateWebPushEndpoint(
				payload.endpoint,
				config.endpointPolicy,
			).pipe(Effect.result);
			if (endpointCheck._tag === "Failure") return { status: 400, disabled: true };
			const p256dh = payload.keys.p256dh;
			const auth = payload.keys.auth;
			if (!p256dh || !auth) return { status: 400, disabled: true };
			const nowMs = yield* Clock.currentTimeMillis;
			const body = fitting((sealed) => presentation(payload, sealed), WEB_PUSH_MAX_PLAINTEXT);
			const encrypted = yield* Effect.tryPromise({
				try: () =>
					encryptWebPushPayload(
						encoder.encode(body),
						toOwnedBytes(base64UrlDecode(p256dh)),
						base64UrlDecode(auth),
					),
				catch: (cause) => providerFailure("WebPush", cause),
			});
			const headers: Record<string, string> = {
				authorization: vapidAuthorization(provider, payload.endpoint, nowMs),
				"content-encoding": "aes128gcm",
				"content-type": "application/octet-stream",
				ttl: String(payload.ttlSeconds),
				urgency: webPushUrgency[payload.urgency],
			};
			if (payload.collapseTag !== undefined) headers.topic = shortTag(payload.collapseTag, 32);
			const response = yield* request(
				"WebPush",
				new Request(payload.endpoint, {
					method: "POST",
					headers,
					body: encrypted,
					redirect: "error",
				}),
			);
			return {
				status: response.status,
				...(response.status === 404 || response.status === 410 ? { disabled: true } : {}),
			};
		});

	const apnsAuthorization = (provider: ApnsProviderConfig) =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			if (apnsToken && nowMs - apnsToken.issuedAt < APNS_TOKEN_TTL_MS) return apnsToken.jwt;
			apnsKey ??= crypto.subtle.importKey(
				"pkcs8",
				pemBody(provider.privateKeyPem),
				{ name: "ECDSA", namedCurve: "P-256" },
				false,
				["sign"],
			);
			const signingInput = `${jsonSegment({ alg: "ES256", kid: provider.keyId })}.${jsonSegment({
				iss: provider.teamId,
				iat: Math.floor(nowMs / 1000),
			})}`;
			const signature = yield* Effect.tryPromise({
				try: async () =>
					signES256Bytes(
						await (apnsKey as Promise<CryptoKey>),
						toOwnedBytes(encoder.encode(signingInput)),
					),
				catch: (cause) => {
					apnsKey = undefined;
					return providerFailure("APNs", cause);
				},
			});
			const jwt = `${signingInput}.${base64UrlEncode(signature)}`;
			apnsToken = { jwt, issuedAt: nowMs };
			return jwt;
		});

	const sendApns = (payload: PushTransportPayload): Effect.Effect<PushSendOutcome, HubError> =>
		Effect.gen(function* () {
			const provider = config.apns;
			if (!provider) return yield* Effect.fail(notConfigured("APNs"));
			const nowMs = yield* Clock.currentTimeMillis;
			const jwt = yield* apnsAuthorization(provider);
			const expiresAt = Math.floor(nowMs / 1000) + payload.ttlSeconds;
			const body = fitting((sealed) => {
				const { title, body: text, badge, ...rest } = presentation(payload, sealed);
				return {
					aps: {
						alert: { title, body: text },
						badge,
						"mutable-content": 1,
						...(payload.urgency === "urgent" ? { sound: "default" } : {}),
						...(payload.threadId !== undefined ? { "thread-id": payload.threadId } : {}),
					},
					hudson: { ...rest, exp: expiresAt },
				};
			}, APNS_MAX_PAYLOAD);
			const headers: Record<string, string> = {
				authorization: `bearer ${jwt}`,
				"apns-topic": provider.topic,
				"apns-push-type": "alert",
				"apns-priority": payload.urgency === "low" ? "5" : "10",
				"apns-expiration": String(Math.floor(nowMs / 1000) + payload.ttlSeconds),
				"content-type": "application/json",
			};
			if (payload.collapseTag !== undefined)
				headers["apns-collapse-id"] = shortTag(payload.collapseTag, 64);
			const url = new URL(
				`/3/device/${encodeURIComponent(payload.endpoint)}`,
				provider.origin ?? DEFAULT_APNS_ORIGIN,
			);
			const response = yield* request("APNs", new Request(url, { method: "POST", headers, body }));
			if (response.status === 200) return { status: 200 };
			const reason = yield* Effect.promise(() =>
				response
					.json()
					.then((value) => String((value as { reason?: unknown }).reason ?? ""))
					.catch(() => ""),
			);
			if (reason === "ExpiredProviderToken" || reason === "InvalidProviderToken")
				apnsToken = undefined;
			const gone =
				response.status === 410 ||
				reason === "BadDeviceToken" ||
				reason === "Unregistered" ||
				reason === "DeviceTokenNotForTopic";
			return { status: response.status, ...(gone ? { disabled: true } : {}) };
		});

	const fcmAccessToken = (provider: FcmProviderConfig) =>
		Effect.gen(function* () {
			const nowMs = yield* Clock.currentTimeMillis;
			if (fcmToken && fcmToken.expiresAt > nowMs) return fcmToken.accessToken;
			const tokenUri = provider.tokenUri ?? DEFAULT_FCM_TOKEN_URI;
			fcmKey ??= crypto.subtle.importKey(
				"pkcs8",
				pemBody(provider.privateKeyPem),
				{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
				false,
				["sign"],
			);
			const iat = Math.floor(nowMs / 1000);
			const signingInput = `${jsonSegment({ alg: "RS256", typ: "JWT" })}.${jsonSegment({
				iss: provider.clientEmail,
				scope: FCM_SCOPE,
				aud: tokenUri,
				iat,
				exp: iat + 3600,
			})}`;
			const signature = yield* Effect.tryPromise({
				try: async () =>
					new Uint8Array(
						await crypto.subtle.sign(
							"RSASSA-PKCS1-v1_5",
							await (fcmKey as Promise<CryptoKey>),
							encoder.encode(signingInput),
						),
					),
				catch: (cause) => {
					fcmKey = undefined;
					return providerFailure("FCM", cause);
				},
			});
			const response = yield* request(
				"FCM",
				new Request(tokenUri, {
					method: "POST",
					headers: { "content-type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({
						grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
						assertion: `${signingInput}.${base64UrlEncode(signature)}`,
					}),
				}),
			);
			const grant = yield* Effect.tryPromise({
				try: () => response.json() as Promise<{ access_token?: unknown; expires_in?: unknown }>,
				catch: (cause) => providerFailure("FCM", cause),
			});
			if (!response.ok || typeof grant.access_token !== "string")
				return yield* Effect.fail(
					hubError("unavailable", 503, `FCM token exchange failed with ${response.status}`),
				);
			const lifetime = typeof grant.expires_in === "number" ? grant.expires_in : 3600;
			fcmToken = {
				accessToken: grant.access_token,
				expiresAt: nowMs + Math.max(60, lifetime - 60) * 1000,
			};
			return grant.access_token;
		});

	const sendFcm = (payload: PushTransportPayload): Effect.Effect<PushSendOutcome, HubError> =>
		Effect.gen(function* () {
			const provider = config.fcm;
			if (!provider) return yield* Effect.fail(notConfigured("FCM"));
			const accessToken = yield* fcmAccessToken(provider);
			const data = fitting(
				(sealed) =>
					Object.fromEntries(
						Object.entries(presentation(payload, sealed)).map(([k, v]) => [k, String(v)]),
					),
				FCM_MAX_DATA,
			);
			const message = {
				message: {
					token: payload.endpoint,
					data: JSON.parse(data) as Record<string, string>,
					android: {
						priority: payload.urgency === "low" ? "NORMAL" : "HIGH",
						ttl: `${payload.ttlSeconds}s`,
						...(payload.collapseTag !== undefined
							? { collapse_key: shortTag(payload.collapseTag, 64) }
							: {}),
					},
				},
			};
			const url = new URL(
				`/v1/projects/${encodeURIComponent(provider.projectId)}/messages:send`,
				provider.origin ?? DEFAULT_FCM_ORIGIN,
			);
			const response = yield* request(
				"FCM",
				new Request(url, {
					method: "POST",
					headers: {
						authorization: `Bearer ${accessToken}`,
						"content-type": "application/json",
					},
					body: JSON.stringify(message),
				}),
			);
			if (response.ok) return { status: response.status };
			if (response.status === 401) fcmToken = undefined;
			const errorCodes = yield* Effect.promise(() =>
				response
					.json()
					.then((value) =>
						(
							(value as { error?: { details?: { errorCode?: unknown }[] } }).error?.details ?? []
						).map((d) => String(d.errorCode ?? "")),
					)
					.catch(() => [] as string[]),
			);
			const gone = response.status === 404 || errorCodes.includes("UNREGISTERED");
			return { status: response.status, ...(gone ? { disabled: true } : {}) };
		});

	return {
		send: (payload) =>
			payload.transport === "webpush"
				? sendWebPush(payload)
				: payload.transport === "apns"
					? sendApns(payload)
					: sendFcm(payload),
	};
}

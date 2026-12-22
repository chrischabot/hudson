import * as Effect from "effect/Effect";
import { canonicalBytes } from "./canonical.ts";
import {
	base64UrlDecode,
	base64UrlEncode,
	concatBytes,
	type P256PublicJwk,
	p256JwkToPublicKey,
	randomBytes,
	toOwnedBytes,
} from "./crypto.ts";
import { HpkeError, hpkeOpen, hpkeSeal } from "./hpke.ts";
import { packSealedMailboxBytes, unpackSealedMailboxBytes } from "./hub.ts";

const NOTIFICATION_DOMAIN = "hudson/notification/v1";
const NOTIFICATION_KEY_INFO = "hudson/notification-key/v1";
const NONCE_BYTES = 12;
const KEY_BYTES = 32;

interface NotificationContent {
	readonly notificationId: string;
	readonly hostId: string;
	readonly threadId?: string;
	readonly threadTitle?: string;
	readonly kind: string;
	readonly title: string;
	readonly body: string;
	readonly link?: string;
	readonly actionIds?: readonly string[];
	readonly requestId?: string;
	readonly expiresAt?: number;
}

interface NotificationRecipient {
	readonly principalId: string;
	readonly kx: P256PublicJwk;
}

interface SealedNotification {
	readonly sealed: Uint8Array<ArrayBuffer>;
	readonly wraps: Readonly<Record<string, string>>;
}

function notificationAad(account: string, notificationId: string): Uint8Array<ArrayBuffer> {
	return toOwnedBytes(canonicalBytes({ domain: NOTIFICATION_DOMAIN, account, notificationId }));
}

function importContentKey(key: Uint8Array<ArrayBuffer>, usage: "encrypt" | "decrypt") {
	return crypto.subtle.importKey("raw", key, { name: "AES-GCM" }, false, [usage]);
}

export function sealNotification(
	account: string,
	content: NotificationContent,
	recipients: readonly NotificationRecipient[],
): Effect.Effect<SealedNotification, HpkeError> {
	return Effect.gen(function* () {
		const aad = notificationAad(account, content.notificationId);
		const key = randomBytes(KEY_BYTES);
		const nonce = randomBytes(NONCE_BYTES);
		const ciphertext = yield* Effect.tryPromise({
			try: async () =>
				new Uint8Array(
					await crypto.subtle.encrypt(
						{ name: "AES-GCM", iv: nonce, additionalData: aad },
						await importContentKey(key, "encrypt"),
						toOwnedBytes(canonicalBytes(content)),
					),
				),
			catch: (cause) =>
				new HpkeError({ code: "seal_failed", message: "Notification sealing failed", cause }),
		});
		const wraps: Record<string, string> = {};
		for (const recipient of recipients) {
			const box = yield* hpkeSeal({
				recipientPublicKey: p256JwkToPublicKey(recipient.kx),
				info: NOTIFICATION_KEY_INFO,
				aad,
				plaintext: key,
			});
			wraps[recipient.principalId] = base64UrlEncode(
				packSealedMailboxBytes(box.enc, box.ciphertext),
			);
		}
		return { sealed: concatBytes(nonce, ciphertext), wraps };
	});
}

export function openNotification(params: {
	readonly account: string;
	readonly notificationId: string;
	readonly sealed: Uint8Array;
	readonly wrap: string;
	readonly kxPrivateKey: Uint8Array;
}): Effect.Effect<NotificationContent, HpkeError> {
	return Effect.gen(function* () {
		const aad = notificationAad(params.account, params.notificationId);
		const box = yield* Effect.try({
			try: () => {
				const unpacked = unpackSealedMailboxBytes(base64UrlDecode(params.wrap));
				return {
					enc: Uint8Array.from(unpacked.enc),
					ciphertext: Uint8Array.from(unpacked.ciphertext),
				};
			},
			catch: (cause) =>
				new HpkeError({ code: "invalid_ciphertext", message: "Malformed notification key", cause }),
		});
		const key = yield* hpkeOpen({
			recipientKey: params.kxPrivateKey,
			info: NOTIFICATION_KEY_INFO,
			aad,
			box,
		});
		if (params.sealed.byteLength <= NONCE_BYTES)
			return yield* new HpkeError({
				code: "invalid_ciphertext",
				message: "Notification payload is truncated",
			});
		const opened = yield* Effect.tryPromise({
			try: async () =>
				new Uint8Array(
					await crypto.subtle.decrypt(
						{
							name: "AES-GCM",
							iv: toOwnedBytes(params.sealed.subarray(0, NONCE_BYTES)),
							additionalData: aad,
						},
						await importContentKey(toOwnedBytes(key), "decrypt"),
						toOwnedBytes(params.sealed.subarray(NONCE_BYTES)),
					),
				),
			catch: (cause) =>
				new HpkeError({ code: "open_failed", message: "Notification payload did not open", cause }),
		});
		const content = yield* Effect.try({
			try: () => JSON.parse(new TextDecoder().decode(opened)) as NotificationContent,
			catch: (cause) =>
				new HpkeError({ code: "invalid_ciphertext", message: "Notification is not JSON", cause }),
		});
		if (content.notificationId !== params.notificationId)
			return yield* new HpkeError({
				code: "integrity_mismatch",
				message: "Notification identifier does not match its envelope",
			});
		return content;
	});
}

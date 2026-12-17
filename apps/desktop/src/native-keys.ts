import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makePlatformError } from "@hudson/platform/errors";
import {
	aes256GcmOpen,
	base64UrlDecode,
	base64UrlEncode,
	p256Keygen,
	p256PublicKeyFromPrivate,
	p256PublicKeyToJwk,
	p256Sign,
	x25519Agree,
	x25519Keygen,
	x25519PublicKeyFromPrivate,
	zeroize,
} from "@hudson/protocol/crypto";
import { createDpopProof } from "@hudson/protocol/dpop";
import { hpkeOpen } from "@hudson/protocol/hpke";
import { jwkThumbprint } from "@hudson/protocol/trust";
import * as Effect from "effect/Effect";
import {
	type DesktopNativeContext,
	type NativeHandlers,
	toBytes,
	writeFileAtomic,
} from "./native.ts";

const DEVICE_OBJECT_KEY_INFO = "hudson/device-object-key/v1";

interface DeviceKeys {
	readonly sig: Uint8Array;
	readonly kx: Uint8Array;
	readonly nx: Uint8Array;
}

export function makeDeviceKeyCustody(ctx: DesktopNativeContext) {
	const path = join(ctx.userData, "device-keys.bin");
	let cached: DeviceKeys | undefined;
	const unavailable = (message: string) =>
		makePlatformError("storage_failed", message, { channel: "hudson:keys:public" });
	const load = Effect.suspend(() => {
		if (cached !== undefined) return Effect.succeed(cached);
		if (!ctx.electron.safeStorage.isEncryptionAvailable())
			return Effect.fail(
				unavailable("OS key storage is unavailable, so device keys cannot be kept."),
			);
		return Effect.try({
			try: () => {
				if (existsSync(path)) {
					const stored = JSON.parse(
						ctx.electron.safeStorage.decryptString(new Uint8Array(readFileSync(path))),
					) as Record<"sig" | "kx" | "nx", string>;
					cached = {
						sig: base64UrlDecode(stored.sig),
						kx: base64UrlDecode(stored.kx),
						nx: base64UrlDecode(stored.nx),
					};
				} else {
					const created = {
						sig: p256Keygen().privateKey,
						kx: p256Keygen().privateKey,
						nx: x25519Keygen().privateKey,
					};
					writeFileAtomic(
						path,
						ctx.electron.safeStorage.encryptString(
							JSON.stringify({
								sig: base64UrlEncode(created.sig),
								kx: base64UrlEncode(created.kx),
								nx: base64UrlEncode(created.nx),
							}),
						),
					);
					cached = created;
				}
				return cached;
			},
			catch: (error) => unavailable(error instanceof Error ? error.message : String(error)),
		});
	});
	const publicKeys = (keys: DeviceKeys) => {
		const sig = p256PublicKeyToJwk(p256PublicKeyFromPrivate(keys.sig));
		return {
			sig,
			kx: p256PublicKeyToJwk(p256PublicKeyFromPrivate(keys.kx)),
			nx: base64UrlEncode(x25519PublicKeyFromPrivate(keys.nx)),
			thumbprint: jwkThumbprint(sig),
		};
	};
	const clear = Effect.sync(() => {
		if (cached !== undefined) for (const key of Object.values(cached)) zeroize(key);
		cached = undefined;
		rmSync(path, { force: true });
	});
	return { load, publicKeys, clear };
}

export function makeKeyHandlers(custody: ReturnType<typeof makeDeviceKeyCustody>): NativeHandlers {
	const bytesField = (value: unknown) =>
		typeof value === "string" ? base64UrlDecode(value) : toBytes(value);
	return {
		"hudson:keys:public": () => Effect.map(custody.load, custody.publicKeys),
		"hudson:keys:sign": (payload) =>
			Effect.map(custody.load, (keys) => p256Sign(keys.sig, toBytes(payload))),
		"hudson:keys:prove": (payload) =>
			Effect.flatMap(custody.load, (keys) => {
				const input = payload as {
					readonly method?: string;
					readonly url?: string;
					readonly accessToken?: string;
					readonly nonce?: string;
				};
				return createDpopProof(
					{
						request: { method: input.method ?? "GET", url: input.url ?? "" },
						publicKey: custody.publicKeys(keys).sig,
						...(input.accessToken !== undefined ? { accessToken: input.accessToken } : {}),
						...(input.nonce !== undefined ? { nonce: input.nonce } : {}),
					},
					keys.sig,
				).pipe(
					Effect.map((proof) => ({ proof })),
					Effect.mapError((error) =>
						makePlatformError("bridge_failed", error.message, { channel: "hudson:keys:prove" }),
					),
				);
			}),
		"hudson:keys:noise": (payload) =>
			Effect.flatMap(custody.load, (keys) =>
				Effect.try({
					try: () => x25519Agree(keys.nx, bytesField(payload)),
					catch: () =>
						makePlatformError("bridge_failed", "The peer Noise key is not a valid X25519 key.", {
							channel: "hudson:keys:noise",
						}),
				}),
			),
		"hudson:keys:open": (payload) =>
			Effect.flatMap(custody.load, (keys) => {
				const input = payload as Record<"key" | "associatedData" | "ciphertext", unknown>;
				const wrapped = bytesField(input.key);
				const sealed = bytesField(input.ciphertext);
				return hpkeOpen({
					recipientKey: keys.kx,
					info: DEVICE_OBJECT_KEY_INFO,
					box: {
						enc: new Uint8Array(wrapped.subarray(0, 65)),
						ciphertext: new Uint8Array(wrapped.subarray(65)),
					},
				}).pipe(
					Effect.flatMap((contentKey) =>
						Effect.tryPromise(() =>
							aes256GcmOpen(
								contentKey,
								sealed.subarray(0, 12),
								sealed.subarray(12),
								bytesField(input.associatedData),
							).finally(() => zeroize(contentKey)),
						),
					),
					Effect.mapError(() =>
						makePlatformError(
							"permission_denied",
							"The object could not be opened with this device key.",
							{
								channel: "hudson:keys:open",
							},
						),
					),
				);
			}),
	};
}

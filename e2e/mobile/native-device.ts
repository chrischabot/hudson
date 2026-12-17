import {
	base64UrlDecode,
	base64UrlEncode,
	p256PublicKeyFromPrivate,
	p256PublicKeyToJwk,
	p256Sign,
	x25519Agree,
	x25519PublicKeyFromPrivate,
} from "@hudson/protocol/crypto";
import { hpkeOpen } from "@hudson/protocol/hpke";
import * as Effect from "effect/Effect";

interface PhoneConfig {
	readonly origin: string;
	readonly account: string;
	readonly principalId: string;
	readonly sig: string;
	readonly kx: string;
	readonly noise: string;
}

const config: PhoneConfig = Reflect.get(globalThis, "phoneConfig");
const sig = base64UrlDecode(config.sig);
const kx = base64UrlDecode(config.kx);
const noise = base64UrlDecode(config.noise);
const generation = crypto.randomUUID();
const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
const guarded = <T>(params: { readonly generation?: unknown }, run: () => T | Promise<T>) =>
	params.generation === generation
		? Promise.resolve().then(run)
		: Promise.reject(new Error("The enrolled device has changed"));

const HudsonDevice = {
	state: async () => ({
		generation,
		account: {
			account: config.account,
			principal: config.principalId,
			origin: config.origin,
			name: "Test phone",
		},
	}),
	publicKeys: (params: { generation?: string }) =>
		guarded(params, () => {
			const jwk = p256PublicKeyToJwk(p256PublicKeyFromPrivate(sig));
			return {
				sig: { x: jwk.x, y: jwk.y },
				kx: p256PublicKeyToJwk(p256PublicKeyFromPrivate(kx)),
				nx: base64UrlEncode(x25519PublicKeyFromPrivate(noise)),
			};
		}),
	sign: (params: { generation?: string; bytes: string }) =>
		guarded(params, () => ({ bytes: toBase64(p256Sign(sig, fromBase64(params.bytes))) })),
	agreeNoise: (params: { generation?: string; peer: string }) =>
		guarded(params, () => ({ bytes: toBase64(x25519Agree(noise, fromBase64(params.peer))) })),
	openDirectoryKey: (params: {
		generation?: string;
		wrap: { address: string; enc: string; ciphertext: string };
	}) =>
		guarded(params, async () => ({
			bytes: toBase64(
				await Effect.runPromise(
					hpkeOpen({
						recipientKey: kx,
						info: "hudson/directory-key/v1",
						aad: fromBase64(params.wrap.address),
						box: {
							enc: fromBase64(params.wrap.enc),
							ciphertext: fromBase64(params.wrap.ciphertext),
						},
					}),
				),
			),
		})),
};

Object.assign(globalThis, { Capacitor: { Plugins: { HudsonDevice } } });

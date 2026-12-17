import {
	base64UrlDecode,
	base64UrlEncode,
	concatBytes,
	hkdfSha256,
	p256Keygen,
	p256Verify,
	randomBytes,
	toOwnedBytes,
} from "@hudson/protocol/crypto";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function jwt(token: string) {
	const [header, claims, signature] = token.split(".");
	return {
		claims: JSON.parse(decoder.decode(base64UrlDecode(claims ?? ""))) as Record<string, unknown>,
		signingInput: encoder.encode(`${header}.${claims}`),
		signature: base64UrlDecode(signature ?? ""),
	};
}

interface PushDelivery {
	readonly provider: "webpush" | "apns";
	readonly target: string;
	readonly payload: Record<string, unknown>;
}

export async function startPushDoubles(stack: AsyncDisposableStack) {
	const vapid = p256Keygen();
	const apnsKey = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const browser = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
		"deriveBits",
	])) as CryptoKeyPair;
	const browserPublic = new Uint8Array(await crypto.subtle.exportKey("raw", browser.publicKey));
	const browserAuth = randomBytes(16);
	const delivered: PushDelivery[] = [];

	const openWebPush = async (body: Uint8Array) => {
		const salt = body.subarray(0, 16);
		const idLength = body[20] ?? 0;
		const serverPublic = toOwnedBytes(body.subarray(21, 21 + idLength));
		const peer = await crypto.subtle.importKey(
			"raw",
			serverPublic,
			{ name: "ECDH", namedCurve: "P-256" },
			false,
			[],
		);
		const shared = new Uint8Array(
			await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, browser.privateKey, 256),
		);
		const ikm = hkdfSha256(
			shared,
			browserAuth,
			concatBytes(encoder.encode("WebPush: info\0"), browserPublic, serverPublic),
			32,
		);
		const cek = hkdfSha256(ikm, salt, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
		const nonce = hkdfSha256(ikm, salt, encoder.encode("Content-Encoding: nonce\0"), 12);
		const key = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["decrypt"]);
		const record = new Uint8Array(
			await crypto.subtle.decrypt(
				{ name: "AES-GCM", iv: nonce },
				key,
				toOwnedBytes(body.subarray(21 + idLength)),
			),
		);
		let end = record.length - 1;
		while (end > 0 && record[end] === 0) end--;
		return decoder.decode(record.subarray(0, end));
	};

	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const authorization = request.headers.get("authorization") ?? "";
			if (url.pathname.startsWith("/wp/")) {
				const match = /^vapid t=([^,]+), k=(.+)$/u.exec(authorization);
				const token = match ? jwt(match[1] ?? "") : undefined;
				if (
					!token ||
					match?.[2] !== base64UrlEncode(vapid.publicKey) ||
					!p256Verify(vapid.publicKey, token.signingInput, token.signature)
				)
					return new Response(null, { status: 403 });
				const plaintext = await openWebPush(new Uint8Array(await request.arrayBuffer()));
				delivered.push({
					provider: "webpush",
					target: url.pathname.slice(4),
					payload: JSON.parse(plaintext) as Record<string, unknown>,
				});
				return new Response(null, { status: 201 });
			}
			if (url.pathname.startsWith("/3/device/")) {
				const token = jwt(authorization.replace(/^bearer /u, ""));
				const valid = await crypto.subtle.verify(
					{ name: "ECDSA", hash: "SHA-256" },
					apnsKey.publicKey,
					token.signature,
					token.signingInput,
				);
				if (!valid) return Response.json({ reason: "InvalidProviderToken" }, { status: 403 });
				delivered.push({
					provider: "apns",
					target: decodeURIComponent(url.pathname.slice("/3/device/".length)),
					payload: (await request.json()) as Record<string, unknown>,
				});
				return new Response(null, { status: 200 });
			}
			return new Response(null, { status: 404 });
		},
	});
	stack.defer(() => server.stop(true));
	const origin = `http://127.0.0.1:${server.port}`;
	const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", apnsKey.privateKey));
	return {
		origin,
		delivered,
		env: {
			PUSH_VAPID_PUBLIC_KEY: base64UrlEncode(vapid.publicKey),
			PUSH_VAPID_PRIVATE_KEY: base64UrlEncode(vapid.privateKey),
			PUSH_VAPID_SUBJECT: "mailto:push@hudson.invalid",
			WEBPUSH_TEST_ORIGIN: origin,
			APNS_TEAM_ID: "TEAM123456",
			APNS_KEY_ID: "KEY1234567",
			APNS_PRIVATE_KEY: `-----BEGIN PRIVATE KEY-----\n${pkcs8.toString("base64")}\n-----END PRIVATE KEY-----\n`,
			APNS_TOPIC: "com.hudson.app",
			APNS_ORIGIN: origin,
		},
		browserSubscription: {
			endpoint: `${origin}/wp/browser`,
			keys: { p256dh: base64UrlEncode(browserPublic), auth: base64UrlEncode(browserAuth) },
		},
	};
}

import { canonicalJson } from "@hudson/protocol/canonical";
import {
	base64UrlEncode,
	p256JwkToPublicKey,
	p256Keygen,
	randomBytes,
	x25519Keygen,
} from "@hudson/protocol/crypto";
import { createDpopProof } from "@hudson/protocol/dpop";
import {
	formatHostInvitation,
	HOST_INVITATION_SECRET_BYTES,
	PAIRING_WELCOME_INFO,
	pairingWelcomeMac,
	verifyPairingReveal,
} from "@hudson/protocol/host-invitation";
import { hpkeSeal } from "@hudson/protocol/hpke";
import {
	accountIdFromGenesis,
	createGenesisEntry,
	createNextMembershipEntry,
	jwkThumbprint,
	type SignedMembershipEntry,
	signMembershipEntry,
} from "@hudson/protocol/trust";
import * as Effect from "effect/Effect";

const PRINCIPAL_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

export function principalId(): string {
	const bytes = randomBytes(20);
	return `p_${[...bytes].map((b) => PRINCIPAL_ALPHABET[b % 32]).join("")}`;
}

export async function createAccount(origin: string, options: { recoveryJwk?: object } = {}) {
	const sig = p256Keygen();
	const kx = p256Keygen();
	const noise = x25519Keygen();
	const admin = {
		principalId: principalId(),
		sig,
		kx,
		noise,
	};
	const nowSec = Math.floor(Date.now() / 1000);
	const genesis = createGenesisEntry(
		{
			origin,
			rpId: new URL(origin).hostname,
			device: {
				principalId: admin.principalId,
				kind: "device",
				role: "admin",
				name: "Owner Phone",
				sig: sig.jwk,
				kx: kx.jwk,
				nx: base64UrlEncode(noise.publicKey),
				capabilities: [],
				notAfter: null,
				via: "genesis",
			},
			...(options.recoveryJwk ? { recovery: { sig: options.recoveryJwk, kx: kx.jwk } } : {}),
		} as Parameters<typeof createGenesisEntry>[0],
		sig.privateKey,
		nowSec,
	);
	const account = accountIdFromGenesis(genesis);
	const registered = await fetch(`${origin}/v1/register`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ entries: [genesis] }),
	});
	if (registered.status !== 201) throw new Error(`register failed: ${await registered.text()}`);
	const entries: SignedMembershipEntry[] = [genesis];

	let token: { value: string; expires: number } | undefined;
	const accessToken = async () => {
		if (token && token.expires > Date.now()) return token.value;
		const url = `${origin}/v1/token`;
		const proof = await Effect.runPromise(
			createDpopProof({ request: { method: "POST", url }, publicKey: sig.jwk }, sig.privateKey),
		);
		const res = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", dpop: proof },
			body: JSON.stringify({ account, principal: admin.principalId }),
		});
		if (!res.ok) throw new Error(`token failed: ${res.status} ${await res.text()}`);
		const body = (await res.json()) as { access_token: string };
		token = { value: body.access_token, expires: Date.now() + 60_000 };
		return token.value;
	};

	const call = async (
		method: string,
		path: string,
		body?: unknown,
		extraHeaders?: Readonly<Record<string, string>>,
	) => {
		const url = `${origin}${path}`;
		const access = await accessToken();
		const proof = await Effect.runPromise(
			createDpopProof(
				{ request: { method, url }, publicKey: sig.jwk, accessToken: access },
				sig.privateKey,
			),
		);
		const isBinary = body instanceof Uint8Array;
		return fetch(url, {
			method,
			headers: {
				authorization: `DPoP ${access}`,
				dpop: proof,
				...(body !== undefined
					? { "content-type": isBinary ? "application/octet-stream" : "application/json" }
					: {}),
				...extraHeaders,
			},
			...(body !== undefined
				? { body: isBinary ? Uint8Array.from(body) : JSON.stringify(body) }
				: {}),
		});
	};

	const refreshLog = async () => {
		const res = await call("GET", `/v1/accounts/${account}/log`);
		const body = (await res.json()) as { entries: SignedMembershipEntry[] };
		entries.splice(0, entries.length, ...body.entries);
		return entries;
	};

	const admit = async (record: Record<string, unknown>) => {
		await refreshLog();
		const entry = signMembershipEntry(
			createNextMembershipEntry(entries[entries.length - 1], {
				op: "add_principal",
				ts: Math.floor(Date.now() / 1000),
				signer: { type: "device", kid: jwkThumbprint(sig.jwk) },
				body: record,
			}),
			sig.privateKey,
		);
		return entry;
	};

	return {
		account,
		origin,
		admin,
		call,
		refreshLog,
		admit,
		async addDevice(name: string) {
			const device = {
				principalId: principalId(),
				sig: p256Keygen(),
				kx: p256Keygen(),
				noise: x25519Keygen(),
			};
			const entry = await admit({
				principalId: device.principalId,
				kind: "device",
				role: "admin",
				name,
				sig: device.sig.jwk,
				kx: device.kx.jwk,
				nx: base64UrlEncode(device.noise.publicKey),
				capabilities: [],
				notAfter: null,
				via: "pairing",
			});
			const res = await call("POST", `/v1/accounts/${account}/log`, { entries: [entry] });
			if (!res.ok) throw new Error(`add device failed: ${await res.text()}`);
			return device;
		},
		async enableDeviceCodes() {
			const res = await call("POST", `/v1/device-codes/enable?account=${account}`, {
				enabled: true,
			});
			if (!res.ok) throw new Error(`enable device codes failed: ${await res.text()}`);
		},
		async approveDeviceCode(attemptId: string, userCode: string) {
			const confirm = await call(
				"POST",
				`/v1/device-codes/${attemptId}/confirm?account=${account}`,
				{ code: userCode },
			);
			if (!confirm.ok) throw new Error(`confirm failed: ${await confirm.text()}`);
			const { admission } = (await confirm.json()) as { admission: Record<string, unknown> };
			const entry = await admit(admission);
			const approved = await call(
				"POST",
				`/v1/device-codes/${attemptId}/approve?account=${account}`,
				{ entry },
			);
			if (!approved.ok) throw new Error(`approve failed: ${await approved.text()}`);
			return entry;
		},
		async inviteHost() {
			const opened = await call("POST", `/v1/pairings?account=${account}`, { kind: "host" });
			if (!opened.ok) throw new Error(`pairing open failed: ${await opened.text()}`);
			const view = (await opened.json()) as { pairingId: string };
			const secret = randomBytes(HOST_INVITATION_SECRET_BYTES);
			return {
				link: formatHostInvitation({ origin, account, pairing: view.pairingId, secret }),
				async welcome() {
					for (;;) {
						const res = await call("GET", `/v1/pairings/${view.pairingId}?account=${account}`);
						const state = (await res.json()) as {
							state: string;
							guestCommitment?: string;
							guestMac?: string;
							guestSigJwk?: { kty: "EC"; crv: "P-256"; x: string; y: string };
							guestKxJwk?: { kty: "EC"; crv: "P-256"; x: string; y: string };
							guestNx?: string;
							guestPlatform?: string;
							guestPrincipal?: string;
							guestHostId?: string;
						};
						if (state.state !== "revealed" || !state.guestSigJwk || !state.guestKxJwk) {
							await Bun.sleep(100);
							continue;
						}
						const keys = {
							sig: state.guestSigJwk,
							kx: state.guestKxJwk,
							nx: state.guestNx ?? "",
							platform: state.guestPlatform ?? "",
							principal: state.guestPrincipal ?? "",
							hostId: state.guestHostId ?? "",
						};
						if (
							!verifyPairingReveal(
								secret,
								view.pairingId,
								{ commitment: state.guestCommitment ?? "", mac: state.guestMac ?? "" },
								keys,
							)
						)
							throw new Error("pairing reveal failed MAC verification");
						const confirmed = await call(
							"POST",
							`/v1/pairings/${view.pairingId}/confirm?account=${account}`,
							{ matched: true, requestId: crypto.randomUUID() },
						);
						if (!confirmed.ok) throw new Error(`confirm failed: ${await confirmed.text()}`);
						const entry = await admit({
							principalId: keys.principal,
							kind: "host",
							role: "host",
							name: "Joined Host",
							sig: keys.sig,
							kx: keys.kx,
							nx: keys.nx,
							capabilities: [],
							notAfter: null,
							via: "pairing",
							hostId: keys.hostId,
						});
						const appended = await call("POST", `/v1/accounts/${account}/log`, {
							entries: [entry],
						});
						if (!appended.ok) throw new Error(`append failed: ${await appended.text()}`);
						const { head } = (await appended.json()) as { head: { seq: number; hash: string } };
						const box = await Effect.runPromise(
							hpkeSeal({
								recipientPublicKey: p256JwkToPublicKey(keys.kx),
								info: PAIRING_WELCOME_INFO,
								plaintext: new TextEncoder().encode(
									canonicalJson({ head, mac: pairingWelcomeMac(secret, view.pairingId, head) }),
								),
							}),
						);
						const sealed = new Uint8Array(box.enc.byteLength + box.ciphertext.byteLength);
						sealed.set(box.enc, 0);
						sealed.set(box.ciphertext, box.enc.byteLength);
						const welcomed = await call(
							"POST",
							`/v1/pairings/${view.pairingId}/welcome?account=${account}`,
							{
								admittedSeq: entry.seq,
								sig: keys.sig,
								kx: keys.kx,
								platform: keys.platform,
								sealed: base64UrlEncode(sealed),
							},
						);
						if (!welcomed.ok) throw new Error(`welcome failed: ${await welcomed.text()}`);
						return entry;
					}
				},
			};
		},
	};
}

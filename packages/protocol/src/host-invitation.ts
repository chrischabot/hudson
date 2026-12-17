import * as Data from "effect/Data";
import { canonicalBytes } from "./canonical.ts";
import {
	base64UrlDecode,
	base64UrlEncode,
	constantTimeEqual,
	hmacSha256,
	type P256PublicJwk,
	sha256,
} from "./crypto.ts";

export const HOST_INVITATION_SECRET_BYTES = 20;
export const PAIRING_WELCOME_INFO = "hudson/pairing-welcome/v1";
const COMMIT_DOMAIN = "hudson/pairing-commit/v1";
const MAC_DOMAIN = "hudson/pairing-mac/v1";
const WELCOME_DOMAIN = "hudson/pairing-welcome-mac/v1";
const ACCOUNT_RE = /^acct_[a-z2-7]{26}$/u;
const PAIRING_RE = /^[A-Za-z0-9_-]{8,64}$/u;

export class HostInvitationError extends Data.TaggedError("HostInvitationError")<{
	readonly message: string;
}> {}

export interface HostInvitation {
	readonly origin: string;
	readonly account: string;
	readonly pairing: string;
	readonly secret: Uint8Array;
}

export interface PairingGuestKeys {
	readonly sig: P256PublicJwk;
	readonly kx: P256PublicJwk;
	readonly nx: string;
	readonly platform: string;
	readonly principal: string;
	readonly hostId: string;
}

function loopback(url: URL): boolean {
	return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

export function formatHostInvitation(invitation: HostInvitation): string {
	const url = new URL("hudson://join");
	url.searchParams.set("v", "1");
	url.searchParams.set("cp", invitation.origin);
	url.searchParams.set("a", invitation.account);
	url.searchParams.set("p", invitation.pairing);
	url.searchParams.set("k", base64UrlEncode(invitation.secret));
	return url.href;
}

export function parseHostInvitation(raw: string): HostInvitation {
	const invalid = () => new HostInvitationError({ message: "Invalid Hudson host invitation" });
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw invalid();
	}
	if (url.protocol !== "hudson:" || url.hostname !== "join" || url.username || url.hash)
		throw invalid();
	const fields = new Map<string, string>();
	for (const [name, value] of url.searchParams) {
		if (!["v", "cp", "a", "p", "k"].includes(name) || fields.has(name)) throw invalid();
		fields.set(name, value);
	}
	const origin = fields.get("cp") ?? "";
	let control: URL;
	try {
		control = new URL(origin);
	} catch {
		throw invalid();
	}
	const account = fields.get("a") ?? "";
	const pairing = fields.get("p") ?? "";
	const encoded = fields.get("k") ?? "";
	if (
		fields.get("v") !== "1" ||
		control.origin !== origin ||
		(control.protocol !== "https:" && !loopback(control)) ||
		!ACCOUNT_RE.test(account) ||
		!PAIRING_RE.test(pairing)
	)
		throw invalid();
	let secret: Uint8Array;
	try {
		secret = base64UrlDecode(encoded);
	} catch {
		throw invalid();
	}
	if (secret.byteLength !== HOST_INVITATION_SECRET_BYTES) throw invalid();
	return { origin, account, pairing, secret };
}

export function pairingCommitment(pairing: string, keys: PairingGuestKeys): string {
	return base64UrlEncode(sha256(canonicalBytes({ domain: COMMIT_DOMAIN, pairing, ...keys })));
}

export function pairingMac(secret: Uint8Array, pairing: string, commitment: string): string {
	return base64UrlEncode(
		hmacSha256(secret, canonicalBytes({ domain: MAC_DOMAIN, pairing, commitment })),
	);
}

export function verifyPairingReveal(
	secret: Uint8Array,
	pairing: string,
	committed: { readonly commitment: string; readonly mac: string },
	keys: PairingGuestKeys,
): boolean {
	const commitment = pairingCommitment(pairing, keys);
	const enc = new TextEncoder();
	return (
		constantTimeEqual(enc.encode(commitment), enc.encode(committed.commitment)) &&
		constantTimeEqual(
			enc.encode(pairingMac(secret, pairing, commitment)),
			enc.encode(committed.mac),
		)
	);
}

export function pairingWelcomeMac(
	secret: Uint8Array,
	pairing: string,
	head: { readonly seq: number; readonly hash: string },
): string {
	return base64UrlEncode(
		hmacSha256(secret, canonicalBytes({ domain: WELCOME_DOMAIN, pairing, head })),
	);
}

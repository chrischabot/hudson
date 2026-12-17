import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { canonicalBytes } from "./canonical.ts";
import { AccountIdString, PrincipalIdString } from "./ids.ts";
import { NOISE_TAG_BYTES } from "./noise.ts";

const NOISE_CARRIER_LABEL = "hudson-ssp/1";
export const NOISE_CARRIER_RECORD_BYTES = 60 * 1024;
export const NOISE_CARRIER_PLAINTEXT_BYTES = NOISE_CARRIER_RECORD_BYTES - NOISE_TAG_BYTES;
const PREFACE_MAX_BYTES = 512;

export const rtcLimits = {
	deadlineMs: 8_000,
	pendingAttempts: 8,
	channelLabel: "hudson",
	stun: "stun:stun.cloudflare.com:3478",
} as const;

const NoiseCarrierPreface = Schema.Struct({
	label: Schema.Literal(NOISE_CARRIER_LABEL),
	account: AccountIdString,
	principal: PrincipalIdString,
});
type NoiseCarrierPreface = typeof NoiseCarrierPreface.Type;

export function encodeNoiseCarrierPreface(account: string, principal: string) {
	return canonicalBytes({ label: NOISE_CARRIER_LABEL, account, principal });
}

export function decodeNoiseCarrierPreface(bytes: Uint8Array): NoiseCarrierPreface | undefined {
	if (bytes.byteLength > PREFACE_MAX_BYTES) return undefined;
	let raw: unknown;
	try {
		raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
	} catch {
		return undefined;
	}
	if (typeof raw !== "object" || raw === null || Object.keys(raw).length !== 3) return undefined;
	return Option.getOrUndefined(Schema.decodeUnknownOption(NoiseCarrierPreface)(raw));
}

export function lanPeerAddress(raw: string): boolean {
	const address = raw.replace(/^\[|\]$/gu, "");
	if (address.includes(":")) {
		const host = URL.parse(`http://[${address}]/`)?.hostname.slice(1, -1);
		if (!host) return false;
		if (host === "::1" || /^f[cd][0-9a-f]{2}:/u.test(host)) return true;
		const mapped = /^::ffff:([a-f0-9]{1,4}):([a-f0-9]{1,4})$/u.exec(host);
		if (!mapped?.[1] || !mapped[2]) return false;
		const high = Number.parseInt(mapped[1], 16);
		const low = Number.parseInt(mapped[2], 16);
		return lanPeerAddress([high >>> 8, high & 255, low >>> 8, low & 255].join("."));
	}
	const octets = address.split(".");
	if (
		octets.length !== 4 ||
		!octets.every((part) => /^(?:0|[1-9]\d{0,2})$/u.test(part) && Number(part) <= 255)
	)
		return false;
	const [a = -1, b = -1] = octets.map(Number);
	return (
		a === 127 ||
		a === 10 ||
		(a === 192 && b === 168) ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 100 && b >= 64 && b <= 127)
	);
}

export function lanSspAddress(raw: string): boolean {
	const url = URL.parse(raw);
	return (
		url !== null &&
		url.protocol === "ws:" &&
		lanPeerAddress(url.hostname) &&
		url.pathname === "/ssp" &&
		!url.username &&
		!url.password &&
		!url.search &&
		!url.hash
	);
}

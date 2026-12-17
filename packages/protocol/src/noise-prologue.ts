import { type CryptoBytes, concatBytes } from "./crypto.ts";

const TEXT_ENCODER = new TextEncoder();
const PROLOGUE_LABEL = TEXT_ENCODER.encode("hudson-ssp/1");

function lengthPrefixedUtf8(value: string): CryptoBytes {
	const encoded = TEXT_ENCODER.encode(value);
	const out = new Uint8Array(4 + encoded.byteLength);
	new DataView(out.buffer).setUint32(0, encoded.byteLength, false);
	out.set(encoded, 4);
	return out;
}

export function buildNoisePrologue(
	account: string,
	initiator: string,
	responder: string,
): CryptoBytes {
	// invariant(04 §2.12): prologue begins with unprefixed ASCII "hudson-ssp/1" followed by three uint32be length-prefixed IDs
	return concatBytes(
		PROLOGUE_LABEL,
		lengthPrefixedUtf8(account),
		lengthPrefixedUtf8(initiator),
		lengthPrefixedUtf8(responder),
	);
}

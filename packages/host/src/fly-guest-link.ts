import {
	hkdfSha256,
	type X25519KeyPair,
	x25519PublicKeyFromPrivate,
} from "@hudson/protocol/crypto";
import { buildNoisePrologue } from "@hudson/protocol/noise";

export const FLY_GUEST_LINK_PORT = 8080;
export const FLY_GUEST_LINK_PATH = "/hudson-link";
export const FLY_GUEST_LINK_COMMANDS: readonly (readonly string[])[] = [
	["hudson", "proxy"],
	["hudson", "guest-link"],
];

const LINK_KEY_INFO = "hudson/fly-guest-link/v1";
const encoder = new TextEncoder();

// invariant(03 Remote sandbox, host-kept): the guest's link key is derived per container host from the parent's own key, so the parent pins it without storing a second secret and no other parent can answer for the guest.
export const flyGuestLinkKey = (
	parentPrivateKey: Uint8Array,
	containerHostId: string,
): X25519KeyPair => {
	const privateKey = hkdfSha256(
		parentPrivateKey,
		undefined,
		encoder.encode(`${LINK_KEY_INFO}:${containerHostId}`),
		32,
	);
	return { privateKey, publicKey: x25519PublicKeyFromPrivate(privateKey) };
};

export const flyGuestLinkPrologue = (parentHostId: string, containerHostId: string) =>
	buildNoisePrologue(LINK_KEY_INFO, parentHostId, containerHostId);

export const flyEdge = (value: unknown, app: string): string => {
	const url = typeof value === "string" ? URL.parse(value) : null;
	const loopback = url !== null && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
	return url && (url.protocol === "https:" || (url.protocol === "http:" && loopback))
		? url.origin
		: `https://${app}.fly.dev`;
};

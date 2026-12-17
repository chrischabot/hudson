import { createHash } from "node:crypto";
import type { InteractionId } from "@hudson/protocol/ids";
import { encodeUlidFromDigest } from "@hudson/shared/identity";

export const ulidFrom = (seed: string) =>
	encodeUlidFromDigest(createHash("sha256").update(seed).digest());

export const interactionIdFor = (thread: string, callId: string) =>
	`int_${ulidFrom(`${thread}\0${callId}`)}` as InteractionId;

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export const requestIdFor = (key: string) => {
	const hex = sha256(key);
	const variant = ((Number.parseInt(hex.charAt(16), 16) & 3) | 8).toString(16);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

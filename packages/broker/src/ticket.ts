import { constantTimeEqual, hexEncode, hmacSha256, randomBytes } from "@hudson/protocol/crypto";
import { type BrokerPrincipal, isBrokerPrincipal } from "./principal-gate.ts";

const textEncoder = new TextEncoder();

export const DEFAULT_BROKER_TICKET_TTL_MS = 5 * 60_000;

export interface BrokerTicketOptions {
	readonly principal?: BrokerPrincipal;
	readonly ttlMs?: number;
	readonly expiresAt?: number;
	readonly nonce?: string;
	readonly nowMs?: number;
}

export type TicketVerificationResult =
	| {
			readonly valid: true;
			readonly principal: BrokerPrincipal;
			readonly expiresAt: number;
			readonly nonce: string;
	  }
	| {
			readonly valid: false;
			readonly reason: "malformed" | "expired" | "bad_signature";
	  };

function signBrokerTicketMac(
	key: Uint8Array,
	brokerEpoch: number,
	threadId: string,
	runnerInstanceId: string,
	placementEpoch: number | undefined,
	expiresAt: number,
	nonce: string,
	principal: BrokerPrincipal,
): string {
	const payload = textEncoder.encode(
		`hudson/bp1/ticket/v1:${brokerEpoch}:${threadId}:${runnerInstanceId}:${placementEpoch ?? 0}:${expiresAt}:${nonce}:${principal}`,
	);
	return hexEncode(hmacSha256(key, payload));
}

export function issueBrokerSessionTicket(
	key: Uint8Array,
	brokerEpoch: number,
	threadId: string,
	runnerInstanceId: string,
	placementEpoch?: number,
	options?: BrokerTicketOptions,
): string {
	const nowMs = options?.nowMs ?? Date.now();
	const ttlMs = options?.ttlMs ?? DEFAULT_BROKER_TICKET_TTL_MS;
	const expiresAt = options?.expiresAt ?? nowMs + ttlMs;
	const nonce = options?.nonce ?? hexEncode(randomBytes(16));
	const principal: BrokerPrincipal = options?.principal ?? "runner";
	const mac = signBrokerTicketMac(
		key,
		brokerEpoch,
		threadId,
		runnerInstanceId,
		placementEpoch,
		expiresAt,
		nonce,
		principal,
	);
	return `v1.${expiresAt}.${nonce}.${principal}.${mac}`;
}

export function parseAndVerifyBrokerSessionTicket(
	key: Uint8Array,
	ticket: string,
	brokerEpoch: number,
	threadId: string,
	runnerInstanceId: string,
	placementEpoch?: number,
	nowMs = Date.now(),
): TicketVerificationResult {
	const parts = ticket.split(".");
	if (parts.length !== 5) return { valid: false, reason: "malformed" };
	const [version, expiresAtStr, nonce, principalStr, providedMac] = parts;
	if (
		version !== "v1" ||
		!expiresAtStr ||
		!/^\d+$/u.test(expiresAtStr) ||
		!nonce ||
		!/^[0-9a-f]{16,128}$/iu.test(nonce) ||
		!principalStr ||
		!isBrokerPrincipal(principalStr) ||
		!providedMac ||
		!/^[0-9a-f]{64}$/iu.test(providedMac)
	) {
		return { valid: false, reason: "malformed" };
	}
	const expiresAt = Number(expiresAtStr);
	if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
		return { valid: false, reason: "malformed" };
	}
	const expectedMac = signBrokerTicketMac(
		key,
		brokerEpoch,
		threadId,
		runnerInstanceId,
		placementEpoch,
		expiresAt,
		nonce,
		principalStr,
	);
	if (!constantTimeEqual(textEncoder.encode(expectedMac), textEncoder.encode(providedMac))) {
		return { valid: false, reason: "bad_signature" };
	}
	if (nowMs > expiresAt) {
		return { valid: false, reason: "expired" };
	}
	return { valid: true, principal: principalStr, expiresAt, nonce };
}

export function verifyBrokerSessionTicket(
	key: Uint8Array,
	ticket: string,
	brokerEpoch: number,
	threadId: string,
	runnerInstanceId: string,
	placementEpoch?: number,
	nowMs = Date.now(),
): boolean {
	return parseAndVerifyBrokerSessionTicket(
		key,
		ticket,
		brokerEpoch,
		threadId,
		runnerInstanceId,
		placementEpoch,
		nowMs,
	).valid;
}

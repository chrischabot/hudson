import { derivedKeyDigest } from "@hudson/protocol/crypto";
import { encodeUlidFromBytes } from "@hudson/shared/identity";
import * as Data from "effect/Data";
import * as Schema from "effect/Schema";

export const BP_FAULT_CODES = [
	"invalid",
	"not_authenticated",
	"version_unsupported",
	"conflict",
	"not_found",
	"not_in_view",
	"denied",
	"too_large",
	"unavailable",
	"timeout",
	"internal",
] as const;

export const BpFaultCode = Schema.Literals(BP_FAULT_CODES);
export type BpFaultCode = typeof BpFaultCode.Type;

export class BrokerFault extends Data.TaggedError("BrokerFault")<{
	readonly code: BpFaultCode;
	readonly message: string;
	readonly preEffect?: boolean;
	readonly detail?: Readonly<Record<string, unknown>>;
	readonly cause?: unknown;
}> {}

export function brokerFault(
	code: BpFaultCode,
	detail?: Readonly<Record<string, unknown>>,
	options?: { readonly message?: string; readonly preEffect?: boolean; readonly cause?: unknown },
): BrokerFault {
	return new BrokerFault({
		code,
		message: options?.message ?? code,
		...(options?.preEffect !== undefined ? { preEffect: options.preEffect } : {}),
		...(detail !== undefined ? { detail } : {}),
		...(options?.cause !== undefined ? { cause: options.cause } : {}),
	});
}

export function brokerPreEffectFault(
	code: BpFaultCode,
	detail?: Readonly<Record<string, unknown>>,
	message?: string,
): BrokerFault {
	return brokerFault(code, detail, {
		preEffect: true,
		...(message !== undefined ? { message } : {}),
	});
}

const SECRET_PROVIDER_ERROR_CODES = [
	"unconfigured",
	"unavailable",
	"vault_locked",
	"auth_denied",
	"rate_limited",
	"no_item",
	"ambiguous",
	"origin_mismatch",
	"passkey_required",
	"no_code",
	"expired",
	"invalid_handle",
	"permission_denied",
] as const;

type SecretProviderErrorCode = (typeof SECRET_PROVIDER_ERROR_CODES)[number];

export class SecretProviderError extends Data.TaggedError("SecretProviderError")<{
	readonly code: SecretProviderErrorCode;
	readonly message: string;
	readonly retryAfterMs?: number;
	readonly cause?: unknown;
}> {}

export class ProfileLeaseError extends Data.TaggedError("ProfileLeaseError")<{
	readonly code: "held" | "lost" | "released" | "invalid_profile" | "crypto_failed" | "io_failed";
	readonly profile: string;
	readonly message: string;
	readonly cause?: unknown;
}> {}

export class McpSamplingError extends Data.TaggedError("McpSamplingError")<{
	readonly code: "invalid_params" | "denied" | "saturated" | "unavailable";
	readonly message: string;
}> {}

export class WebTransportError extends Data.TaggedError("WebTransportError")<{
	readonly code:
		| "invalid_url"
		| "no_address"
		| "reserved_address"
		| "local_blocked"
		| "network_policy"
		| "redirect_blocked"
		| "too_many_redirects"
		| "too_large"
		| "http_error";
	readonly message: string;
	readonly status?: number;
}> {}

export function deterministicUlid(...parts: readonly (string | Uint8Array)[]): string {
	const digest = derivedKeyDigest("hudson/broker/ulid", ...parts);
	return encodeUlidFromBytes(digest.subarray(0, 16));
}

export function makeSecretHandleId(...parts: readonly (string | Uint8Array)[]): string {
	return `sh_${deterministicUlid("secret-handle", ...parts)}`;
}

export function makePurchaseEnvelopeId(...parts: readonly (string | Uint8Array)[]): string {
	return `pe_${deterministicUlid("purchase-envelope", ...parts)}`;
}

export function makeRecordId(prefix: string, ...parts: readonly (string | Uint8Array)[]): string {
	return `${prefix}_${deterministicUlid(prefix, ...parts)}`;
}

export const BP_UNKNOWN_COMPUTER_SCRIPT = Object.freeze({
	state: "unknown" as const,
	message:
		"The desktop helper disconnected after receiving the script. Read the screen before repeating any action.",
});

export const BP_UNKNOWN_OUTCOME = Object.freeze({
	state: "unknown" as const,
	message: "The connection dropped and the outcome is unknown; check before repeating it.",
});

export function bpFaultToJsonRpcError(fault: BrokerFault): {
	readonly code: number;
	readonly message: string;
	readonly data: Readonly<Record<string, unknown>>;
} {
	const detail: Record<string, unknown> = fault.detail ? { ...fault.detail } : {};
	const detailCode = typeof detail.code === "string" ? detail.code : undefined;
	delete detail.code;
	if (detailCode !== undefined && detail.reason === undefined) {
		detail.reason = detailCode;
	}
	return {
		code: -32000,
		message: fault.message,
		data: {
			...detail,
			code: fault.code,
		},
	};
}

export function isExplicitPreEffectError(error: unknown): error is BrokerFault {
	if (!(error instanceof BrokerFault)) return false;
	if (error.preEffect === true) return true;
	return (
		error.code === "invalid" ||
		error.code === "denied" ||
		error.code === "not_found" ||
		error.code === "not_in_view" ||
		error.code === "not_authenticated" ||
		error.code === "conflict" ||
		error.code === "version_unsupported"
	);
}

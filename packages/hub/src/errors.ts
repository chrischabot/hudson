import * as Data from "effect/Data";

type HubErrorCode =
	| "invalid_request"
	| "invalid_genesis"
	| "invalid_signature"
	| "invalid_token"
	| "invalid_dpop"
	| "use_dpop_nonce"
	| "dpop_replay"
	| "ticket_replayed"
	| "clock_skew"
	| "forbidden"
	| "unauthorized"
	| "not_found"
	| "conflict"
	| "expired"
	| "cancelled"
	| "rate_limited"
	| "payload_too_large"
	| "precondition_failed"
	| "fenced"
	| "revoked"
	| "storage_error"
	| "crypto_error"
	| "unavailable"
	| "unsupported"
	| "upgrade_required"
	| "version_mismatch";

export class HubError extends Data.TaggedError("HubError")<{
	readonly code: HubErrorCode;
	readonly message: string;
	readonly status: number;
	readonly details?: Readonly<Record<string, unknown>>;
}> {}

export function hubError(
	code: HubErrorCode,
	status: number,
	message: string,
	details?: Readonly<Record<string, unknown>>,
): HubError {
	return new HubError({
		code,
		status,
		message,
		...(details !== undefined ? { details } : {}),
	});
}

export function hubErrorResponse(error: HubError): Response {
	const body: Record<string, unknown> = {
		error: error.code,
		message: error.message,
		...(error.details ?? {}),
	};
	return Response.json(body, {
		status: error.status,
		headers: { "cache-control": "no-store" },
	});
}

export function jsonNoStore(body: unknown, status = 200, extraHeaders?: HeadersInit): Response {
	const headers = new Headers(extraHeaders);
	headers.set("cache-control", "no-store");
	return Response.json(body, { status, headers });
}

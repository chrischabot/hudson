import { type ProcessExitCode, SspError, type SspErrorCode } from "@hudson/protocol/errors";
import * as Data from "effect/Data";
import * as Schema from "effect/Schema";

export const HOST_CALL_ERROR_CODES = [
	"stale_owner",
	"busy",
	"shutting_down",
	"not_found",
	"not_authorised",
	"invalid",
	"unavailable",
	"unsupported",
	"conflict",
	"idempotency_conflict",
	"forbidden",
	"incompatible",
	"unknown_thread",
	"fenced",
	"moved",
	"overloaded",
	"too_large",
	"aborted",
] as const;

export const HostCallErrorCodeSchema = Schema.Literals(HOST_CALL_ERROR_CODES);
export type HostCallErrorCode = typeof HostCallErrorCodeSchema.Type;

export class HostCallError extends Schema.TaggedError<HostCallError>()("HostCallError", {
	code: HostCallErrorCodeSchema,
	message: Schema.String,
	retryAfterMs: Schema.optionalKey(Schema.Number),
	movedTo: Schema.optionalKey(Schema.String),
	details: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
}) {}

export class DaemonPreflightError extends Data.TaggedError("DaemonPreflightError")<{
	readonly code:
		| "root_forbidden"
		| "bad_locale"
		| "unsafe_path"
		| "low_fd_limit"
		| "already_running"
		| "incompatible_daemon"
		| "lock_failed";
	readonly exitCode: ProcessExitCode;
	readonly message: string;
	readonly cause?: unknown;
}> {}

export class DaemonAdmissionError extends Data.TaggedError("DaemonAdmissionError")<{
	readonly code: "busy" | "shutting_down";
	readonly message: string;
	readonly retryAfterMs?: number;
}> {}

const SSH_STEPS = [
	"resolve",
	"connect",
	"master",
	"probe",
	"install",
	"enrol",
	"forward",
	"proxy",
	"auth",
	"repair",
	"remove",
] as const;

type SshStep = (typeof SSH_STEPS)[number];

export class SshProblem extends Data.TaggedError("SshProblem")<{
	readonly step: SshStep;
	readonly code:
		| "invalid_target"
		| "host_key_mismatch"
		| "host_key_unknown"
		| "auth_failed"
		| "unreachable"
		| "timeout"
		| "probe_failed"
		| "unsupported_platform"
		| "release_invalid"
		| "install_failed"
		| "forward_failed"
		| "proxy_closed"
		| "permission_denied"
		| "removal_refused";
	readonly message: string;
	readonly retryable: boolean;
	readonly repairHint?: string;
	readonly details?: Readonly<Record<string, unknown>>;
}> {}

export class TerminalContainerError extends Data.TaggedError("TerminalContainerError")<{
	readonly engine: "docker" | "apple" | "fly";
	readonly code:
		| "engine_unavailable"
		| "unsupported_feature"
		| "image_invalid"
		| "ownership_mismatch"
		| "volume_lost"
		| "enrollment_invalid"
		| "lifecycle_conflict"
		| "exec_failed";
	readonly message: string;
	readonly details?: Readonly<Record<string, unknown>>;
}> {}

export class HostStoreError extends Data.TaggedError("HostStoreError")<{
	readonly code:
		| "closed"
		| "corrupt"
		| "busy"
		| "idempotency_conflict"
		| "fenced"
		| "not_found"
		| "invalid"
		| "io";
	readonly message: string;
	readonly cause?: unknown;
}> {}

export class HostRecoveryError extends Data.TaggedError("HostRecoveryError")<{
	readonly code:
		| "corrupt"
		| "conflict"
		| "both_copies_present"
		| "not_found"
		| "peer_required"
		| "unauthorized_peer"
		| "digest_mismatch"
		| "salvage_read_only"
		| "unsafe_path"
		| "io";
	readonly message: string;
	readonly cause?: unknown;
}> {}

const SSP_DIRECT_CODES: ReadonlySet<string> = new Set<SspErrorCode>([
	"unknown_thread",
	"unknown_entry",
	"unknown_blob",
	"not_authorised",
	"invalid",
	"too_large",
	"overloaded",
	"busy",
	"unavailable",
	"unsupported",
	"stale_owner",
	"fenced",
	"moved",
	"shutting_down",
	"aborted",
]);

export function hostCallErrorToSsp(error: HostCallError): SspError {
	let code: SspErrorCode;
	if (SSP_DIRECT_CODES.has(error.code)) {
		code = error.code as SspErrorCode;
	} else if (error.code === "forbidden") {
		code = "not_authorised";
	} else if (error.code === "incompatible") {
		code = "unsupported";
	} else if (error.code === "conflict" || error.code === "idempotency_conflict") {
		code = "invalid";
	} else if (error.code === "not_found") {
		code = "unknown_thread";
	} else {
		code = "unavailable";
	}
	return new SspError({
		code,
		message: error.message,
		...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
		...(error.movedTo !== undefined ? { movedTo: error.movedTo } : {}),
		...(error.details !== undefined ? { details: error.details } : {}),
	});
}

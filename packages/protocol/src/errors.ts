import * as Schema from "effect/Schema";
import {
	installerExitCodes,
	installerExitMessages,
	KNOWN_PROCESS_EXIT_CODES,
	type ProcessExitCode,
	processExitCodes,
	processExitDescriptions,
} from "./exit-codes.ts";
import { NonNegativeInt } from "./ids.ts";

export {
	installerExitCodes,
	installerExitMessages,
	KNOWN_PROCESS_EXIT_CODES,
	type ProcessExitCode,
	processExitCodes,
	processExitDescriptions,
};

export const SSP_ERROR_CODES = [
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
] as const;

export const SspErrorCode = Schema.Literals(SSP_ERROR_CODES);
export type SspErrorCode = typeof SspErrorCode.Type;
export const errorCode = SspErrorCode;

export interface UserVisibleCode {
	readonly code: string;
	readonly behaviour: string;
	readonly docsAnchor: string;
}

export const clientBehaviour = Object.freeze({
	unknown_thread: "refresh-directory-and-route",
	unknown_entry: "discard-cache-and-subscribe",
	unknown_blob: "show-unavailable",
	not_authorised: "show-without-retry",
	invalid: "report-client-fault",
	too_large: "show-limit",
	overloaded: "retry-after",
	busy: "retry-after",
	unavailable: "retry-keep-subscription",
	unsupported: "offer-host-update",
	stale_owner: "follow-directory",
	fenced: "follow-directory",
	moved: "follow-directory",
	shutting_down: "reconnect-and-retry",
	aborted: "none",
} satisfies Record<SspErrorCode, string>);

export const protocolCodes: readonly UserVisibleCode[] = Object.freeze(
	SSP_ERROR_CODES.map((code) => ({
		code,
		behaviour: clientBehaviour[code],
		docsAnchor: `protocol/errors#${code}`,
	})),
);

export const PROJECT_REFUSAL_CODES = [
	"account_scope",
	"ambiguous_project",
	"area_conflict",
	"area_unclaimed",
	"cannot_wait",
	"cascade_depth",
	"channel_exists",
	"channel_unavailable",
	"closed_work_item",
	"conflict",
	"consultation_closed",
	"consultation_operation",
	"consultation_pending",
	"consultation_round",
	"contribute_without_owner",
	"decision_changed",
	"decision_closed",
	"duplicate_finding",
	"duty_evidence_mismatch",
	"fails_hiring_test",
	"forgotten_source",
	"goal_required",
	"handover_closed",
	"host_unavailable",
	"idempotency_conflict",
	"imperative",
	"inactive_area",
	"inactive_assignee",
	"inactive_command",
	"inactive_staff",
	"incomplete_handover",
	"invalid_area",
	"invalid_area_lease",
	"invalid_args",
	"invalid_deadline",
	"invalid_decision",
	"invalid_domain",
	"invalid_expected",
	"invalid_goal",
	"invalid_grant",
	"invalid_handover",
	"invalid_handover_recipient",
	"invalid_headline",
	"invalid_incident_key",
	"invalid_interaction",
	"invalid_memory",
	"invalid_option",
	"invalid_origin",
	"invalid_patch",
	"invalid_replacement",
	"invalid_repo_path",
	"invalid_review",
	"invalid_role",
	"invalid_scope",
	"invalid_sequence",
	"invalid_time",
	"invalid_transition",
	"maintenance_only",
	"manager_recipient",
	"message_too_long",
	"missing_charter",
	"missing_decision",
	"missing_evidence",
	"missing_goal",
	"missing_handover",
	"missing_handover_artifact",
	"missing_lineage",
	"missing_repository",
	"missing_thread",
	"not_asker",
	"not_consulted",
	"not_due",
	"not_found",
	"not_retired",
	"not_reviewing",
	"notes_too_long",
	"one_recipient",
	"out_of_scope",
	"owner_constraint",
	"owner_limit",
	"peer_request_only",
	"position_already_posted",
	"positions_pending",
	"post_too_long",
	"project_deleted",
	"quote_mismatch",
	"reinstate_expired",
	"review_pending",
	"role_never_store",
	"role_path_taken",
	"run_identity_mismatch",
	"run_required",
	"scope_unavailable",
	"seat_closed",
	"secret_rejected",
	"sensitive_preference",
	"setup_applied",
	"setup_closed",
	"source_required",
	"source_unavailable",
	"staff_thread_unavailable",
	"stale_acceptance",
	"stale_context",
	"stale_duty_evidence",
	"stale_evidence",
	"stale_grant",
	"stale_handover",
	"stale_review",
	"stale_revision",
	"stale_source",
	"stale_state",
	"stale_version",
	"subject_exists",
	"target_required",
	"text_too_long",
	"unassigned_work",
	"unknown_acceptance",
	"unknown_area_claim",
	"unknown_board_thread",
	"unknown_command",
	"unknown_decision",
	"unknown_duty",
	"unknown_evidence",
	"unknown_finding",
	"unknown_message",
	"unknown_message_cause",
	"unknown_operation",
	"unknown_owner_decision",
	"unknown_project",
	"unknown_recommendation",
	"unknown_run_thread",
	"unknown_seat",
	"unknown_setup_plan",
	"unknown_staff",
	"unknown_template",
	"unknown_work_item",
	"unobserved_head",
	"unresolved_caveat",
	"update_too_detailed",
	"update_too_long",
	"use_operation",
	"work_not_delivered",
	"working_state",
	"wrong_assignee",
	"wrong_command_target",
	"wrong_home",
	"wrong_message_type",
	"wrong_seat",
] as const;

export const ProjectRefusalCode = Schema.Literals(PROJECT_REFUSAL_CODES);
export type ProjectRefusalCode = typeof ProjectRefusalCode.Type;

export const projectRefusalCodes: readonly UserVisibleCode[] = Object.freeze(
	PROJECT_REFUSAL_CODES.map((code) => ({
		code,
		behaviour: "show-blocker-and-next-action",
		docsAnchor: `project/refusals#${code}`,
	})),
);

const RP_JSONRPC_CODES = Object.freeze({
	parseError: -32700,
	invalidRequest: -32600,
	methodNotFound: -32601,
	invalidParams: -32602,
	applicationError: -32000,
} as const);

const RpJsonRpcCode = Schema.Literals([
	RP_JSONRPC_CODES.parseError,
	RP_JSONRPC_CODES.invalidRequest,
	RP_JSONRPC_CODES.methodNotFound,
	RP_JSONRPC_CODES.invalidParams,
	RP_JSONRPC_CODES.applicationError,
]);

const RP_ERROR_CODES = [
	"parse_error",
	"invalid_request",
	"unsupported",
	"invalid",
	"not_authenticated",
	"thread_not_bound",
	"no_session_on_host",
	"sign_in_required",
	"plan_usage_disabled",
	"authority_unreachable",
	"refresh_not_ready",
	"transient",
	"version_unsupported",
	"superseded",
	"closed",
	"busy",
	"commands_running",
	"not_found",
	"conflict",
	"too_large",
	"storage",
	"unavailable",
	"overloaded",
	"internal",
	"idempotency_conflict",
	"migration_conflict",
	"stale_owner",
	"not_authorised",
	"read_only",
] as const;

const RpErrorCode = Schema.Literals(RP_ERROR_CODES);

const BP_ERROR_CODES = [
	"not_authenticated",
	"version_unsupported",
	"invalid",
	"not_in_view",
	"not_found",
	"unavailable",
	"auth_required",
	"needs_grant",
	"denied",
	"conflict",
	"too_large",
	"timeout",
	"internal",
] as const;

const BpErrorCode = Schema.Literals(BP_ERROR_CODES);

const STORAGE_ERROR_CLASSES = ["busy", "full", "corrupt", "io", "fenced"] as const;
const StorageErrorClass = Schema.Literals(STORAGE_ERROR_CLASSES);

const AUTH_ERROR_CODES = [
	"not_authenticated",
	"not_authorised",
	"invalid_token",
	"token_expired",
	"dpop_invalid",
	"dpop_replay",
	"principal_revoked",
	"sign_in_required",
	"handshake_refused",
	"fork_detected",
] as const;
const AuthErrorCode = Schema.Literals(AUTH_ERROR_CODES);

const POLICY_DENIAL_CODES = [
	"denied",
	"needs_grant",
	"account_halted",
	"budget_exceeded",
	"owner_rule_denied",
	"confirmation_required",
	"sandbox_required",
] as const;
const PolicyDenialCode = Schema.Literals(POLICY_DENIAL_CODES);

const ErrorDetails = Schema.Record(Schema.String, Schema.Unknown);

class ProtocolError extends Schema.TaggedError<ProtocolError>()("ProtocolError", {
	code: Schema.String,
	message: Schema.String,
	docsAnchor: Schema.optionalKey(Schema.String),
	details: Schema.optionalKey(ErrorDetails),
}) {}

export class SspError extends Schema.TaggedError<SspError>()("SspError", {
	code: SspErrorCode,
	message: Schema.String,
	retryAfterMs: Schema.optionalKey(NonNegativeInt),
	movedTo: Schema.optionalKey(Schema.String),
	details: Schema.optionalKey(ErrorDetails),
}) {
	get behaviour(): string {
		return clientBehaviour[this.code];
	}
	get docsAnchor(): string {
		return `protocol/errors#${this.code}`;
	}
}

class RpError extends Schema.TaggedError<RpError>()("RpError", {
	rpcCode: RpJsonRpcCode,
	code: RpErrorCode,
	message: Schema.String,
	retryAfterMs: Schema.optionalKey(NonNegativeInt),
	retryAt: Schema.optionalKey(NonNegativeInt),
	path: Schema.optionalKey(Schema.Array(Schema.Union([Schema.String, NonNegativeInt]))),
	storageClass: Schema.optionalKey(StorageErrorClass),
	ref: Schema.optionalKey(Schema.String),
	details: Schema.optionalKey(ErrorDetails),
}) {}

class BpError extends Schema.TaggedError<BpError>()("BpError", {
	code: BpErrorCode,
	message: Schema.String,
	details: Schema.optionalKey(ErrorDetails),
}) {}

export class ProjectRefusalError extends Schema.TaggedError<ProjectRefusalError>()(
	"ProjectRefusalError",
	{
		code: ProjectRefusalCode,
		message: Schema.String,
		nextAction: Schema.optionalKey(Schema.String),
		details: Schema.optionalKey(ErrorDetails),
	},
) {
	get behaviour(): string {
		return "show-blocker-and-next-action";
	}
	get docsAnchor(): string {
		return `project/refusals#${this.code}`;
	}
}

class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
	storageClass: StorageErrorClass,
	message: Schema.String,
	operation: Schema.optionalKey(Schema.String),
	path: Schema.optionalKey(Schema.String),
}) {}

class BusyBeforeBeginError extends Schema.TaggedError<BusyBeforeBeginError>()(
	"BusyBeforeBeginError",
	{ message: Schema.String, retryAfterMs: Schema.optionalKey(NonNegativeInt) },
) {}

class CommitOutcomeUnknownError extends Schema.TaggedError<CommitOutcomeUnknownError>()(
	"CommitOutcomeUnknownError",
	{
		message: Schema.String,
		requestId: Schema.optionalKey(Schema.String),
		settlementKey: Schema.optionalKey(Schema.String),
	},
) {}

class FenceSupersededError extends Schema.TaggedError<FenceSupersededError>()(
	"FenceSupersededError",
	{
		message: Schema.String,
		writerEpoch: NonNegativeInt,
		expectedWriterEpoch: Schema.optionalKey(NonNegativeInt),
		placementEpoch: NonNegativeInt,
		expectedPlacementEpoch: Schema.optionalKey(NonNegativeInt),
		movedTo: Schema.optionalKey(Schema.String),
	},
) {}

class PolicyDeniedError extends Schema.TaggedError<PolicyDeniedError>()("PolicyDeniedError", {
	code: PolicyDenialCode,
	message: Schema.String,
	source: Schema.optionalKey(Schema.String),
	requiresConfirmation: Schema.optionalKey(Schema.Boolean),
	details: Schema.optionalKey(ErrorDetails),
}) {}

class AuthError extends Schema.TaggedError<AuthError>()("AuthError", {
	code: AuthErrorCode,
	message: Schema.String,
	retryAfterMs: Schema.optionalKey(NonNegativeInt),
	challenge: Schema.optionalKey(Schema.String),
}) {}

type HudsonError =
	| ProtocolError
	| SspError
	| RpError
	| BpError
	| ProjectRefusalError
	| StoreError
	| BusyBeforeBeginError
	| CommitOutcomeUnknownError
	| FenceSupersededError
	| PolicyDeniedError
	| AuthError;

export const allUserVisibleCodes: readonly UserVisibleCode[] = Object.freeze([
	...protocolCodes,
	...projectRefusalCodes,
]);

function toSspError(error: HudsonError): SspError {
	switch (error._tag) {
		case "SspError":
			return error;
		case "ProjectRefusalError":
			return new SspError({
				code: "invalid",
				message: error.message,
				details: { refusalCode: error.code, ...(error.details ?? {}) },
			});
		case "FenceSupersededError":
			return new SspError({
				code: error.movedTo !== undefined ? "moved" : "fenced",
				message: error.message,
				...(error.movedTo !== undefined ? { movedTo: error.movedTo } : {}),
			});
		case "BusyBeforeBeginError":
			return new SspError({
				code: "busy",
				message: error.message,
				...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
			});
		case "CommitOutcomeUnknownError":
			return new SspError({ code: "unavailable", message: error.message });
		case "StoreError":
			return new SspError({
				code:
					error.storageClass === "fenced"
						? "fenced"
						: error.storageClass === "busy"
							? "busy"
							: "unavailable",
				message: error.message,
			});
		case "AuthError":
		case "PolicyDeniedError":
			return new SspError({ code: "not_authorised", message: error.message });
		case "ProtocolError":
			return new SspError({ code: "invalid", message: error.message });
		case "RpError": {
			switch (error.code) {
				case "not_authenticated":
				case "not_authorised":
				case "sign_in_required":
				case "read_only":
					return new SspError({ code: "not_authorised", message: error.message });
				case "too_large":
					return new SspError({ code: "too_large", message: error.message });
				case "overloaded":
					return new SspError({
						code: "overloaded",
						message: error.message,
						...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
					});
				case "busy":
				case "commands_running":
					return new SspError({
						code: "busy",
						message: error.message,
						...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
					});
				case "unsupported":
				case "version_unsupported":
					return new SspError({ code: "unsupported", message: error.message });
				case "stale_owner":
					return new SspError({ code: "stale_owner", message: error.message });
				case "superseded":
					return new SspError({ code: "fenced", message: error.message });
				case "closed":
					return new SspError({ code: "shutting_down", message: error.message });
				case "invalid":
				case "invalid_request":
				case "parse_error":
					return new SspError({ code: "invalid", message: error.message });
				default:
					return new SspError({
						code: "unavailable",
						message: error.message,
						...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
					});
			}
		}
		case "BpError": {
			switch (error.code) {
				case "not_authenticated":
				case "auth_required":
				case "needs_grant":
				case "denied":
					return new SspError({ code: "not_authorised", message: error.message });
				case "version_unsupported":
					return new SspError({ code: "unsupported", message: error.message });
				case "too_large":
					return new SspError({ code: "too_large", message: error.message });
				case "invalid":
				case "not_in_view":
					return new SspError({ code: "invalid", message: error.message });
				default:
					return new SspError({ code: "unavailable", message: error.message });
			}
		}
	}
}

export function toUserVisibleCode(error: HudsonError): UserVisibleCode {
	if (error._tag === "ProjectRefusalError") {
		return { code: error.code, behaviour: error.behaviour, docsAnchor: error.docsAnchor };
	}
	const ssp = toSspError(error);
	return { code: ssp.code, behaviour: ssp.behaviour, docsAnchor: ssp.docsAnchor };
}

export function toProcessExitCode(error: HudsonError): number {
	switch (error._tag) {
		case "StoreError":
			return error.storageClass === "fenced"
				? processExitCodes.threadLocked
				: error.storageClass === "busy"
					? processExitCodes.temporaryFailure
					: processExitCodes.storageFailure;
		case "BusyBeforeBeginError":
			return processExitCodes.temporaryFailure;
		case "CommitOutcomeUnknownError":
			return processExitCodes.temporaryFailure;
		case "FenceSupersededError":
			return processExitCodes.threadLocked;
		case "AuthError":
			return error.code === "handshake_refused"
				? processExitCodes.handshakeRefused
				: processExitCodes.failed;
		case "ProtocolError":
			return processExitCodes.usage;
		case "SspError":
			if (error.code === "unsupported") return processExitCodes.incompatible;
			if (error.code === "fenced" || error.code === "stale_owner") {
				return processExitCodes.threadLocked;
			}
			if (error.code === "busy" || error.code === "overloaded" || error.code === "unavailable") {
				return processExitCodes.temporaryFailure;
			}
			return processExitCodes.failed;
		case "RpError":
			if (error.code === "version_unsupported" || error.code === "unsupported") {
				return processExitCodes.incompatible;
			}
			if (error.code === "superseded" || error.code === "stale_owner") {
				return processExitCodes.threadLocked;
			}
			if (error.code === "storage") {
				return error.storageClass === "fenced"
					? processExitCodes.threadLocked
					: processExitCodes.storageFailure;
			}
			if (
				error.code === "transient" ||
				error.code === "unavailable" ||
				error.code === "overloaded"
			) {
				return processExitCodes.temporaryFailure;
			}
			return processExitCodes.failed;
		case "BpError":
			if (error.code === "version_unsupported") return processExitCodes.incompatible;
			if (error.code === "not_authenticated") return processExitCodes.handshakeRefused;
			if (error.code === "unavailable" || error.code === "timeout") {
				return processExitCodes.temporaryFailure;
			}
			return processExitCodes.failed;
		case "ProjectRefusalError":
		case "PolicyDeniedError":
			return processExitCodes.failed;
	}
}

import * as Schema from "effect/Schema";

const LinkRefusalReasonSchema = Schema.Literals([
	"ssh_host_key_changed",
	"ssh_authentication_failed",
	"ssh_server_penalty",
	"host_update_required",
	"client_update_required",
	"not_enrolled",
	"revoked",
	"daily_cap",
	"service_missing",
	"service_stopped",
	"fenced",
	"offline",
	"capacity",
]);
export type LinkRefusalReason = Schema.Schema.Type<typeof LinkRefusalReasonSchema>;

export class ClientError extends Schema.TaggedError<ClientError>()("ClientError", {
	code: Schema.String,
	message: Schema.String,
	detail: Schema.optionalKey(Schema.String),
}) {}

export class LinkRefusalError extends Schema.TaggedError<LinkRefusalError>()("LinkRefusalError", {
	reason: LinkRefusalReasonSchema,
	message: Schema.String,
	terminal: Schema.Boolean,
	hostId: Schema.optionalKey(Schema.String),
	carrier: Schema.optionalKey(Schema.String),
	detail: Schema.optionalKey(Schema.String),
}) {}

export class TransportError extends Schema.TaggedError<TransportError>()("TransportError", {
	code: Schema.String,
	message: Schema.String,
	retryable: Schema.Boolean,
	carrier: Schema.optionalKey(Schema.String),
	hostId: Schema.optionalKey(Schema.String),
}) {}

export class SspCutoverError extends Schema.TaggedError<SspCutoverError>()("SspCutoverError", {
	code: Schema.Literals([
		"update_before_resume",
		"candidate_failed",
		"sequence_gap",
		"sink_error",
		"protocol_error",
		"overflow",
		"closed",
	]),
	message: Schema.String,
	sid: Schema.optionalKey(Schema.Number),
}) {}

export class OutboxConflictError extends Schema.TaggedError<OutboxConflictError>()(
	"OutboxConflictError",
	{
		code: Schema.Literals([
			"revision_mismatch",
			"lease_fenced",
			"rejected_head",
			"duplicate_request",
			"mailbox_full",
			"mailbox_ineligible",
			"account_revoked",
			"volatile_unconfirmed",
			"secret_reentry_required",
			"draft_conflict",
		]),
		message: Schema.String,
		requestId: Schema.optionalKey(Schema.String),
		threadKey: Schema.optionalKey(Schema.String),
	},
) {}

export class PersistenceError extends Schema.TaggedError<PersistenceError>()("PersistenceError", {
	code: Schema.Literals([
		"io_failed",
		"busy",
		"corrupt_record",
		"erased",
		"lease_lost",
		"schema_mismatch",
		"unsupported_version",
		"quota_exceeded",
		"invalid_witness",
	]),
	message: Schema.String,
	store: Schema.optionalKey(Schema.String),
}) {}

export class ProjectionError extends Schema.TaggedError<ProjectionError>()("ProjectionError", {
	code: Schema.Literals([
		"fenced_page",
		"invalid_cursor",
		"offline_hole",
		"generation_mismatch",
		"no_progress",
		"invalid_entry",
	]),
	message: Schema.String,
	conversationId: Schema.optionalKey(Schema.String),
}) {}

export class QueryError extends Schema.TaggedError<QueryError>()("QueryError", {
	code: Schema.Literals(["detached", "aborted", "rpc_failed", "decode_failed"]),
	message: Schema.String,
	hostId: Schema.String,
	method: Schema.String,
}) {}

export class PrefsError extends Schema.TaggedError<PrefsError>()("PrefsError", {
	code: Schema.Literals(["decode_failed", "write_failed"]),
	message: Schema.String,
}) {}

export class ProjectGapError extends Schema.TaggedError<ProjectGapError>()("ProjectGapError", {
	projectId: Schema.String,
	expectedSeq: Schema.Number,
	receivedSeq: Schema.Number,
	message: Schema.String,
}) {}

export class MoveBridgeError extends Schema.TaggedError<MoveBridgeError>()("MoveBridgeError", {
	code: Schema.Literals([
		"same_host",
		"unsupported_carrier",
		"nonce_mismatch",
		"migration_mismatch",
		"manifest_mismatch",
		"blob_failed",
		"cancelled",
		"aborted",
	]),
	message: Schema.String,
}) {}

export class UploadError extends Schema.TaggedError<UploadError>()("UploadError", {
	code: Schema.Literals([
		"hash_mismatch",
		"blob_evicted",
		"limit_exceeded",
		"relay_failed",
		"probe_failed",
		"aborted",
	]),
	message: Schema.String,
	attachmentId: Schema.optionalKey(Schema.String),
}) {}

export class ComposerError extends Schema.TaggedError<ComposerError>()("ComposerError", {
	code: Schema.Literals([
		"blocked",
		"draft_conflict",
		"attachment_invalid",
		"queue_action_failed",
		"aborted",
	]),
	message: Schema.String,
}) {}

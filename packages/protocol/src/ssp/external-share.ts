import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt, Sha256Hex } from "../fields.ts";
import { args, stored } from "../schema.ts";
import type { SspMethodContract } from "./primitives.ts";

const ExternalShareSourceType = Schema.Literals(["brief", "artifact", "thread", "review"]);
const ExternalShareTargetKind = Schema.Literals(["github-gist", "byo-http"]);
const ExternalShareAudience = Schema.Literals(["secret", "unlisted", "public", "anyone_with_link"]);
const ExternalShareState = Schema.Literals([
	"pending",
	"published",
	"revoking",
	"revoked",
	"failed",
]);

const ExternalShareFileSchema = Schema.Struct({
	name: NonEmptyText,
	content: Schema.String,
	mediaType: Schema.optionalKey(NonEmptyText),
});

const ExternalShareLedgerRowSchema = stored({
	shareId: NonEmptyText,
	sourceType: ExternalShareSourceType,
	sourceId: NonEmptyText,
	artifactDigest: NonEmptyText,
	targetKind: ExternalShareTargetKind,
	targetLabel: NonEmptyText,
	audience: ExternalShareAudience,
	payloadSha256: Sha256Hex,
	externalId: Schema.NullOr(Schema.String),
	externalUrl: Schema.NullOr(Schema.String),
	revokeUrl: Schema.NullOr(Schema.String),
	approvalReceiptId: Schema.NullOr(Schema.String),
	state: ExternalShareState,
	revokeDeadlineMs: Schema.NullOr(NonNegInt),
	errorMessage: Schema.NullOr(Schema.String),
	createdAtMs: NonNegInt,
	updatedAtMs: NonNegInt,
});

const ExternalShareAskSchema = stored({
	reason: Schema.Literal("share"),
	forThread: Schema.Literal(false),
	shareId: NonEmptyText,
	sourceType: ExternalShareSourceType,
	sourceId: NonEmptyText,
	artifactDigest: NonEmptyText,
	targetKind: ExternalShareTargetKind,
	targetLabel: NonEmptyText,
	audience: ExternalShareAudience,
	audienceWidens: Schema.Boolean,
	payloadSha256: Sha256Hex,
	byteCount: NonNegInt,
	fileCount: NonNegInt,
	warning: Schema.Boolean,
});

export const externalShareContracts = {
	"externalShare.list": {
		mutation: false,
		replay: "safe",
		params: args({
			sourceId: Schema.optionalKey(NonEmptyText),
		}),
		result: stored({
			shares: Schema.Array(ExternalShareLedgerRowSchema),
		}),
	},
	"externalShare.preflight": {
		mutation: false,
		replay: "safe",
		params: args({
			sourceType: ExternalShareSourceType,
			sourceId: NonEmptyText,
			artifactDigest: NonEmptyText,
			targetKind: ExternalShareTargetKind,
			targetUrl: Schema.optionalKey(NonEmptyText),
			allowInsecureLocalhost: Schema.optionalKey(Schema.Boolean),
			audience: ExternalShareAudience,
			priorAudience: Schema.optionalKey(ExternalShareAudience),
			title: NonEmptyText,
			description: Schema.optionalKey(Schema.String),
			files: Schema.Array(ExternalShareFileSchema),
			redactionMode: Schema.optionalKey(Schema.Literals(["block", "redact"])),
		}),
		result: stored({
			targetKind: ExternalShareTargetKind,
			targetLabel: NonEmptyText,
			audience: ExternalShareAudience,
			audienceWidens: Schema.Boolean,
			files: Schema.Array(ExternalShareFileSchema),
			byteCount: NonNegInt,
			fileCount: NonNegInt,
			redactedCount: NonNegInt,
			payloadSha256: Sha256Hex,
		}),
	},
	"externalShare.publish": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			sourceType: ExternalShareSourceType,
			sourceId: NonEmptyText,
			artifactDigest: NonEmptyText,
			targetKind: ExternalShareTargetKind,
			targetUrl: Schema.optionalKey(NonEmptyText),
			allowInsecureLocalhost: Schema.optionalKey(Schema.Boolean),
			audience: ExternalShareAudience,
			priorAudience: Schema.optionalKey(ExternalShareAudience),
			title: NonEmptyText,
			description: Schema.optionalKey(Schema.String),
			files: Schema.Array(ExternalShareFileSchema),
			redactionMode: Schema.optionalKey(Schema.Literals(["block", "redact"])),
		}),
		result: stored({
			share: ExternalShareLedgerRowSchema,
		}),
	},
	"externalShare.revoke": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			shareId: NonEmptyText,
			now: Schema.optionalKey(Schema.Boolean),
			cancel: Schema.optionalKey(Schema.Boolean),
			graceMs: Schema.optionalKey(NonNegInt),
		}),
		result: stored({
			share: ExternalShareLedgerRowSchema,
		}),
	},
	"externalShare.approvals.list": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({
			pending: Schema.Array(ExternalShareAskSchema),
		}),
	},
	"externalShare.approvals.resolve": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			shareId: NonEmptyText,
			approved: Schema.Boolean,
			approvalReceiptId: Schema.optionalKey(NonEmptyText),
			payloadSha256: Schema.optionalKey(Sha256Hex),
			audience: Schema.optionalKey(ExternalShareAudience),
			reason: Schema.optionalKey(Schema.String),
		}),
		result: stored({
			resolved: Schema.Boolean,
			shareId: NonEmptyText,
		}),
	},
} as const satisfies Record<string, SspMethodContract>;

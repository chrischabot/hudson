import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt, PosInt } from "../fields.ts";
import { ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import type { SspMethodContract } from "./primitives.ts";

const ImportSourceKindSchema = Schema.Literals(["claude_code", "codex", "cursor"]);
export type ImportSourceKind = Schema.Schema.Type<typeof ImportSourceKindSchema>;

const OnboardDoctorStatusSchema = Schema.Literals(["ok", "warn", "fail"]);

const OnboardDoctorStepRowSchema = stored({
	step: Schema.Literals(["modelProvider", "github", "workspace", "firstSession"]),
	status: OnboardDoctorStatusSchema,
	optional: Schema.Boolean,
	detail: Schema.String,
	command: Schema.optionalKey(Schema.String),
});

export type OnboardDoctorStepRow = Schema.Schema.Type<typeof OnboardDoctorStepRowSchema>;

const OnboardDoctorResultSchema = stored({
	ready: Schema.Boolean,
	steps: stored({
		modelProvider: OnboardDoctorStepRowSchema,
		github: OnboardDoctorStepRowSchema,
		workspace: OnboardDoctorStepRowSchema,
		firstSession: OnboardDoctorStepRowSchema,
	}),
	rows: Schema.Array(OnboardDoctorStepRowSchema),
	commands: Schema.Array(Schema.String),
});

export type OnboardDoctorResult = Schema.Schema.Type<typeof OnboardDoctorResultSchema>;

const OnboardCheckProviderParamsSchema = args({
	presetId: NonEmptyText,
	apiKey: Schema.optionalKey(Schema.String),
	baseUrl: Schema.optionalKey(Schema.String),
	envVar: Schema.optionalKey(Schema.String),
});

export type OnboardCheckProviderParams = Schema.Schema.Type<
	typeof OnboardCheckProviderParamsSchema
>;

const OnboardCheckProviderResultSchema = stored({
	ok: Schema.Boolean,
	presetId: Schema.String,
	status: Schema.Literals([
		"ready",
		"unauthorized",
		"unreachable",
		"invalid_url",
		"missing_key",
		"server_error",
	]),
	focusField: Schema.NullOr(Schema.Literals(["keyField", "urlField"])),
	message: Schema.String,
	modelsCount: NonNegInt,
	allowSaveAnyway: Schema.Boolean,
});

const SessionImportCandidateSchema = stored({
	candidateId: NonEmptyText,
	source: ImportSourceKindSchema,
	path: NonEmptyText,
	title: NonEmptyText,
	workspacePath: Schema.NullOr(Schema.String),
	updatedAtMs: NonNegInt,
	messageCount: NonNegInt,
	clientThreadId: NonEmptyText,
});

export type SessionImportCandidate = Schema.Schema.Type<typeof SessionImportCandidateSchema>;

const SessionImportSourceErrorSchema = stored({
	source: ImportSourceKindSchema,
	path: Schema.String,
	message: Schema.String,
});

export type SessionImportSourceError = Schema.Schema.Type<typeof SessionImportSourceErrorSchema>;

const SessionImportRequestItemSchema = args({
	source: ImportSourceKindSchema,
	path: NonEmptyText,
	clientThreadId: NonEmptyText,
	title: Schema.optionalKey(Schema.String),
	workspacePath: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

export type SessionImportRequestItem = Schema.Schema.Type<typeof SessionImportRequestItemSchema>;

const SessionImportedRecordSchema = stored({
	candidateId: Schema.String,
	source: ImportSourceKindSchema,
	path: Schema.String,
	clientThreadId: Schema.String,
	threadId: ThreadIdString,
	title: Schema.String,
	alreadyImported: Schema.Boolean,
});

export type SessionImportedRecord = Schema.Schema.Type<typeof SessionImportedRecordSchema>;

export const onboardingContracts = {
	"onboard.doctor": {
		mutation: false,
		replay: "safe",
		params: args({
			workspace: Schema.optionalKey(Schema.String),
			checkGithub: Schema.optionalKey(Schema.Boolean),
		}),
		result: OnboardDoctorResultSchema,
	},
	"onboard.check_provider": {
		mutation: false,
		replay: "safe",
		params: OnboardCheckProviderParamsSchema,
		result: OnboardCheckProviderResultSchema,
	},
	"session.import_candidates": {
		mutation: false,
		replay: "safe",
		params: args({
			sources: Schema.optionalKey(Schema.Array(ImportSourceKindSchema)),
			projectPath: Schema.optionalKey(Schema.String),
			query: Schema.optionalKey(Schema.String),
			limit: Schema.optionalKey(PosInt),
			offset: Schema.optionalKey(NonNegInt),
		}),
		result: stored({
			candidates: Schema.Array(SessionImportCandidateSchema),
			total: NonNegInt,
			hasMore: Schema.Boolean,
			errors: Schema.Array(SessionImportSourceErrorSchema),
		}),
	},
	"session.import": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			items: Schema.Array(SessionImportRequestItemSchema).pipe(
				Schema.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
			),
		}),
		result: stored({
			imported: Schema.Array(SessionImportedRecordSchema),
			skipped: Schema.Array(Schema.String),
			errors: Schema.Array(SessionImportSourceErrorSchema),
		}),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;

import * as Schema from "effect/Schema";
import { NonNegInt } from "./fields.ts";
import { ThreadIdString } from "./ids.ts";
import { args, stored } from "./schema.ts";

export const BpSkillsReadParams = args({
	rev: Schema.String,
	file: Schema.optionalKey(Schema.String),
	offset: Schema.optionalKey(NonNegInt),
	load: Schema.optionalKey(
		stored({
			name: Schema.String,
			callId: Schema.String.pipe(Schema.check(Schema.isMaxLength(256))),
		}),
	),
});
export const BpSkillsReadResult = stored({
	text: Schema.String,
	nextOffset: Schema.optionalKey(NonNegInt),
	files: Schema.optionalKey(Schema.Array(Schema.String)),
	binary: Schema.optionalKey(Schema.Literal(true)),
});

export const BpSkillsEnsureParams = args({ revs: Schema.Array(Schema.String) });
export const BpSkillsEnsureResult = stored({
	present: Schema.Array(Schema.String),
	fetching: Schema.Array(Schema.String),
	missing: Schema.Array(Schema.String),
});

export const SkillScope = Schema.Literals(["thread", "role", "project", "owner"]);
const skillUndoFields = {
	undoSource: Schema.optionalKey(Schema.String),
	undoScope: Schema.optionalKey(Schema.Literals(["owner", "role", "project"])),
	undoScopeRef: Schema.optionalKey(Schema.String),
};

export const BpSkillsDraftParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	skill: Schema.String,
	scope: SkillScope,
	ops: Schema.Array(
		Schema.Union([
			stored({ op: Schema.Literal("create"), description: Schema.String, body: Schema.String }),
			stored({ op: Schema.Literal("patch"), patch: Schema.String }),
			stored({ op: Schema.Literal("write_file"), path: Schema.String, text: Schema.String }),
			stored({ op: Schema.Literal("remove_file"), path: Schema.String }),
			stored({ op: Schema.Literal("retire") }),
		]),
	),
	baseRev: Schema.optionalKey(Schema.String),
});
export const BpSkillsDraftResult = stored({
	draftRev: Schema.String,
	appliedInThread: Schema.Boolean,
});

export const BpSkillsSubmitParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	skill: Schema.String,
	draftRev: Schema.String,
	summary: Schema.String,
});
export const BpSkillsSubmitResult = stored({
	rev: Schema.String,
	recordId: Schema.String,
	...skillUndoFields,
});

export const BpSkillsFindParams = args({
	threadId: ThreadIdString,
	query: Schema.String,
	limit: Schema.optionalKey(NonNegInt),
});
export const BpSkillsFindResult = stored({
	rows: Schema.Array(
		stored({
			name: Schema.String,
			source: Schema.String,
			description: Schema.String,
			installs: Schema.optionalKey(NonNegInt),
		}),
	),
});

export const BpSkillsInstallParams = args({
	threadId: ThreadIdString,
	callId: Schema.String,
	source: Schema.String,
	scope: SkillScope,
	name: Schema.optionalKey(Schema.String),
});
export const BpSkillsInstallResult = stored({
	...skillUndoFields,
	name: Schema.String,
	rev: Schema.String,
	recordId: Schema.optionalKey(Schema.String),
	replaced: Schema.optionalKey(Schema.String),
});

export const BpSkillsUnpinParams = args({
	threadId: ThreadIdString,
	name: Schema.String,
	callId: Schema.String.pipe(Schema.check(Schema.isMaxLength(256))),
});
export const BpSkillsUnpinResult = stored({ removed: Schema.Boolean });

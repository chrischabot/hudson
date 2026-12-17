import * as Schema from "effect/Schema";
import { NonEmptyText } from "../fields.ts";
import { ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import type { RpMethodContract } from "./internal.ts";

const HelperShape = Schema.Literals([
	"explorer",
	"worker",
	"reviewer",
	"verifier",
	"specialist",
	"browser",
]);

const HelperName = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,31}$/u));
const RequestKey = Schema.String.check(Schema.isPattern(/^[0-9A-Za-z_.:-]{1,160}$/u));

export const HelperView = stored({
	name: HelperName,
	threadId: ThreadIdString,
	shape: HelperShape,
	state: Schema.Literals(["running", "finished", "failed", "closed"]),
	report: Schema.optionalKey(Schema.String),
	reportId: Schema.optionalKey(NonEmptyText),
});

export const threadHelperContracts = {
	"thread.helper": {
		kind: "request",
		mutation: true,
		params: Schema.Union([
			args({
				op: Schema.Literal("spawn"),
				requestId: RequestKey,
				name: HelperName,
				shape: HelperShape,
				message: NonEmptyText,
				writePaths: Schema.Array(NonEmptyText).check(Schema.isMaxLength(64)),
			}),
			args({
				op: Schema.Literal("send"),
				requestId: RequestKey,
				target: NonEmptyText,
				message: NonEmptyText,
				interrupt: Schema.Boolean,
			}),
			args({ op: Schema.Literal("close"), requestId: RequestKey, target: NonEmptyText }),
			args({ op: Schema.Literal("status") }),
		]),
		result: stored({ helpers: Schema.Array(HelperView) }),
	},
} as const satisfies Record<string, RpMethodContract>;

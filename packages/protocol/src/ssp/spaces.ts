import * as Schema from "effect/Schema";
import { NonEmptyText, NonNegInt, SpaceSlug } from "../fields.ts";
import { args, stored } from "../schema.ts";
import { TrimmedTitle } from "./common.ts";
import type { SspMethodContract } from "./primitives.ts";

const SpaceTables = Schema.Array(
	stored({
		name: NonEmptyText,
		columns: Schema.Array(
			stored({
				name: NonEmptyText,
				type: Schema.String,
				notNull: Schema.Boolean,
				primaryKey: Schema.Boolean,
			}),
		),
		rowCount: NonNegInt,
	}),
);

const SpaceResult = stored({
	space: stored({
		spaceId: NonEmptyText,
		slug: SpaceSlug,
		title: NonEmptyText,
		description: Schema.String,
		kind: Schema.Literals(["ui_spec", "html"]),
		pinned: Schema.Boolean,
		refreshScheduleId: Schema.NullOr(NonEmptyText),
		tableCount: NonNegInt,
		createdAt: NonNegInt,
		updatedAt: NonNegInt,
		asOf: Schema.NullOr(NonNegInt),
		spec: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown)),
		html: Schema.NullOr(Schema.String),
		tables: SpaceTables,
	}),
});

export const spacesContracts = {
	"spaces.list": {
		mutation: false,
		replay: "safe",
		params: args({ pinnedOnly: Schema.optionalKey(Schema.Boolean) }),
		result: stored({
			spaces: Schema.Array(
				stored({
					spaceId: NonEmptyText,
					slug: SpaceSlug,
					title: NonEmptyText,
					description: Schema.String,
					kind: Schema.Literals(["ui_spec", "html"]),
					pinned: Schema.Boolean,
					refreshScheduleId: Schema.NullOr(NonEmptyText),
					tableCount: NonNegInt,
					createdAt: NonNegInt,
					updatedAt: NonNegInt,
					asOf: Schema.NullOr(NonNegInt),
				}),
			),
		}),
	},
	"spaces.get": {
		mutation: false,
		replay: "safe",
		params: args({ slug: SpaceSlug }),
		result: SpaceResult,
	},
	"spaces.create": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			slug: SpaceSlug,
			title: TrimmedTitle,
			description: Schema.optionalKey(
				Schema.String.pipe(
					Schema.check(
						Schema.makeFilter((value) => {
							const trimmed = value.trim();
							return trimmed.length <= 500;
						}),
					),
				),
			),
			kind: Schema.optionalKey(Schema.Literals(["ui_spec", "html"])),
			template: Schema.optionalKey(
				Schema.Literals(["tracker", "comparison", "itinerary", "blank"]),
			),
			schemaSql: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(16000)))),
			seedSql: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(32000)))),
			spec: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
			html: Schema.optionalKey(Schema.String.pipe(Schema.check(Schema.isMaxLength(200000)))),
			pinned: Schema.optionalKey(Schema.Boolean),
			refreshScheduleId: Schema.optionalKey(
				Schema.NullOr(
					Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
				),
			),
		}),
		result: SpaceResult,
	},
	"spaces.update": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			slug: SpaceSlug,
			title: Schema.optionalKey(TrimmedTitle),
			description: Schema.optionalKey(
				Schema.String.pipe(
					Schema.check(
						Schema.makeFilter((value) => {
							const trimmed = value.trim();
							return trimmed.length <= 500;
						}),
					),
				),
			),
			kind: Schema.optionalKey(Schema.Literals(["ui_spec", "html"])),
			spec: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
			html: Schema.optionalKey(
				Schema.NullOr(Schema.String.pipe(Schema.check(Schema.isMaxLength(200000)))),
			),
			pinned: Schema.optionalKey(Schema.Boolean),
			refreshScheduleId: Schema.optionalKey(
				Schema.NullOr(
					Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
				),
			),
			asOf: Schema.optionalKey(Schema.NullOr(NonNegInt)),
		}),
		result: SpaceResult,
	},
	"spaces.query": {
		mutation: false,
		replay: "safe",
		params: args({
			slug: SpaceSlug,
			sql: Schema.String.pipe(
				Schema.check(
					Schema.makeFilter((value) => {
						const trimmed = value.trim();
						return trimmed.length >= 1 && trimmed.length <= 8000;
					}),
				),
			),
			params: Schema.optionalKey(
				Schema.Array(Schema.Union([Schema.String, Schema.Finite, Schema.Null])).pipe(
					Schema.check(Schema.isMaxLength(100)),
				),
			),
			limit: Schema.optionalKey(
				Schema.Int.pipe(
					Schema.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1000)),
				),
			),
		}),
		result: stored({
			columns: Schema.Array(Schema.String),
			rows: Schema.Array(Schema.Record(Schema.String, Schema.Unknown)),
			truncated: Schema.Boolean,
			rowCount: NonNegInt,
		}),
	},
	"spaces.mutate": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			slug: SpaceSlug,
			sql: Schema.String.pipe(
				Schema.check(
					Schema.makeFilter((value) => {
						const trimmed = value.trim();
						return trimmed.length >= 1 && trimmed.length <= 16000;
					}),
				),
			),
			params: Schema.optionalKey(
				Schema.Array(Schema.Union([Schema.String, Schema.Finite, Schema.Null])).pipe(
					Schema.check(Schema.isMaxLength(200)),
				),
			),
		}),
		result: stored({ changes: NonNegInt, tables: SpaceTables, updatedAt: NonNegInt }),
	},
	"spaces.delete": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ slug: SpaceSlug }),
		result: stored({ slug: SpaceSlug, deleted: Schema.Boolean }),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;

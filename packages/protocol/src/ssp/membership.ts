import * as Schema from "effect/Schema";
import { Base64Url32, NonEmptyText, NonNegInt, ValidUrl } from "../fields.ts";
import {
	AccountIdString,
	HostIdString,
	MigrationIdString,
	ProjectIdString,
	ThreadIdString,
	UuidV7,
} from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import { AccountLogEntry } from "./common.ts";
import type { SspMethodContract } from "./primitives.ts";

export const membershipContracts = {
	"host.membership.initialize": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({
			account: AccountIdString,
			genesis_hash: Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u))),
			log: Schema.Tuple([AccountLogEntry, AccountLogEntry]),
		}),
		result: stored({ head: stored({ seq: NonNegInt, hash: Schema.String }) }),
	},
	"host.placement.commit": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({
			id: UuidV7,
			head: args({ seq: IntAboveZero, hash: Base64Url32 }),
			entries: Schema.Array(AccountLogEntry).pipe(Schema.check(Schema.isMinLength(1))),
			locator: stored({
				origin: ValidUrl.pipe(
					Schema.check(
						Schema.makeFilter((value) => {
							const url = URL.parse(value);
							return (
								url !== null &&
								(url.protocol === "https:" || url.protocol === "http:") &&
								value === url.origin
							);
						}),
					),
				),
				account: AccountIdString,
				jurisdiction: Schema.optionalKey(Schema.Literal("eu")),
				owner: Schema.optionalKey(stored({ kind: Schema.Literal("account"), id: AccountIdString })),
			}).pipe(
				Schema.check(
					Schema.makeFilter(({ account, owner }) => owner === undefined || owner.id === account),
				),
			),
			rows: NonNegInt,
		}),
		result: stored({}),
	},
	"host.placement.freeze": {
		mutation: true,
		replay: "idempotent_receipt",
		directLocalOnly: true,
		params: args({
			id: UuidV7,
			head: args({ seq: IntAboveZero, hash: Base64Url32 }),
			entries: Schema.Array(AccountLogEntry).pipe(Schema.check(Schema.isMinLength(1))),
			account: AccountIdString,
		}),
		result: stored({
			rows: Schema.Array(
				Schema.Union([
					stored({
						resourceId: Schema.Union([ThreadIdString, ProjectIdString]),
						epoch: IntAboveZero,
						state: Schema.Literal("settled"),
						hostId: HostIdString,
						activation: Schema.optionalKey(
							stored({
								migrationId: MigrationIdString,
								previousHostId: Schema.optionalKey(HostIdString),
								blobKey: Schema.optionalKey(NonEmptyText),
							}),
						),
					}),
					stored({
						resourceId: Schema.Union([ThreadIdString, ProjectIdString]),
						epoch: IntAboveZero,
						state: Schema.Literal("migrating"),
						hostId: HostIdString,
						migration: Schema.Union([
							stored({
								id: MigrationIdString,
								targetHostId: Schema.NullOr(HostIdString),
								deadline: NonNegInt,
								phase: Schema.Literal("intent"),
							}),
							stored({
								id: MigrationIdString,
								targetHostId: HostIdString,
								deadline: NonNegInt,
								phase: Schema.Literal("verified"),
								manifestSha256: Schema.String.pipe(
									Schema.check(Schema.isPattern(/^[a-fA-F0-9]{64}$/u)),
								),
								secondDeadline: Schema.optionalKey(NonNegInt),
								overdue: Schema.optionalKey(Schema.Literal(true)),
							}),
						]),
					}),
					stored({
						resourceId: Schema.Union([ThreadIdString, ProjectIdString]),
						epoch: IntAboveZero,
						state: Schema.Literal("stored"),
						holder: Schema.Union([
							stored({
								kind: Schema.Literal("custodian"),
								hostId: HostIdString,
								blobKey: Schema.optionalKey(NonEmptyText),
							}),
							stored({ kind: Schema.Literal("relay"), blobKey: NonEmptyText }),
						]),
					}),
				]),
			),
			proofs: Schema.optionalKey(
				Schema.Array(
					stored({
						resourceId: Schema.Union([ThreadIdString, ProjectIdString]),
						sourceHostId: HostIdString,
						epoch: IntAboveZero,
						snapshotEpoch: Schema.optionalKey(IntAboveZero),
						manifestSha256: Schema.String.pipe(
							Schema.check(Schema.isPattern(/^[a-fA-F0-9]{64}$/u)),
						),
						holder: Schema.Union([
							stored({
								kind: Schema.Literal("custodian"),
								hostId: HostIdString,
								blobKey: Schema.optionalKey(NonEmptyText),
							}),
							stored({ kind: Schema.Literal("relay"), blobKey: NonEmptyText }),
						]),
					}).pipe(
						Schema.check(
							Schema.makeFilter(
								(value) => value.snapshotEpoch === undefined || value.snapshotEpoch <= value.epoch,
							),
						),
					),
				),
			),
		}),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;

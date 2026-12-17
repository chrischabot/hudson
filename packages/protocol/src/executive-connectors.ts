import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { CurrencyCode, Hex64 } from "./fields.ts";
export const Domains = {
	ferrite_metrics: ["upgrade", "shutdown"],
	backup_proof: ["verify"],
	launch_board: ["update"],
	sentiment: ["reply"],
	venues: ["reserve"],
	calendar: ["reserve", "invite"],
	lectures: ["rsvp"],
	inventory: ["purchase"],
	stores: ["purchase"],
	email: ["send"],
	returns: ["label"],
	dhl: ["pickup"],
	vacancies: ["apply", "reject"],
	transport: ["book"],
	weather: ["watch"],
} as const;
export const Field = Schema.NonEmptyString.check(Schema.isMaxLength(1024));
export const Sha256Digest = Hex64;
export { CurrencyCode };
export const Domain = Schema.Literals(Object.keys(Domains) as (keyof typeof Domains)[]);
const Key = Schema.NonEmptyString.check(Schema.isMaxLength(160));
const Text = Schema.String.check(Schema.isMaxLength(1024));
export const ConnectorRead = Schema.Struct({
	domain: Domain,
	query: Schema.optionalKey(Text),
	after: Schema.optionalKey(Key),
	limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 16 }))),
});
export const PrepareConnector = Schema.Struct({
	domain: Domain,
	operation: Key,
	target: Key,
	recipients: Schema.Array(Key).check(Schema.isMaxLength(32)),
	body: Text,
});
export const PreparedConnector = Schema.Struct({
	...PrepareConnector.fields,
	revision: Key,
	merchant: Key,
	amountMinor: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
	currency: CurrencyCode,
	fields: Schema.Array(Key).check(Schema.isMaxLength(32)),
	terms: Text,
	expiresMs: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type PreparedConnector = typeof PreparedConnector.Type;
export const ConnectorReceipt = Schema.Struct({
	effectKey: Key,
	bindingDigest: Sha256Digest,
	receipt: Key,
});
export interface ConnectorReply {
	state: string;
	[key: string]: unknown;
}
type ConnectorCommit =
	| { state: "committed"; result: typeof ConnectorReceipt.Type }
	| {
			state: "failed";
			result: {
				committed: false;
				disposition: "unavailable" | "stale" | "human_required";
				reason: string;
			};
	  }
	| { state: "unknown"; result: { reason: string } };
export interface ExecutiveConnectors {
	readonly permitsReceipt: (
		scope: string,
		domain: typeof Domain.Type,
		audience: readonly string[],
	) => boolean;
	readonly checkAudience: (
		scope: string,
		domain: typeof Domain.Type,
		audience: readonly string[],
	) => Effect.Effect<ConnectorReply>;
	readonly read: (
		scope: string,
		query: typeof ConnectorRead.Type,
		audience: readonly string[],
	) => Effect.Effect<ConnectorReply>;
	readonly prepare: (
		scope: string,
		request: typeof PrepareConnector.Type,
		audience: readonly string[],
	) => Effect.Effect<ConnectorReply>;
	readonly commit: (
		scope: string,
		quote: PreparedConnector,
		effectKey: string,
		bindingDigest: string,
		remainingMs: number,
		audience: readonly string[],
	) => Promise<ConnectorCommit>;
	readonly reconcile: (
		scope: string,
		domain: typeof Domain.Type,
		effectKey: string,
		bindingDigest: string,
		audience: readonly string[],
	) => Effect.Effect<ConnectorReply>;
}

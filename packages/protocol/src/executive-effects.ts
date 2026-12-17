import * as Schema from "effect/Schema";
import { canonicalJson, sha256Hex } from "./canonical.ts";
import { CurrencyCode, Field, PreparedConnector } from "./executive-connectors.ts";
import { GitObjectId } from "./fields.ts";
import { PositiveInt, ThreadId } from "./ids.ts";

export const ExecutiveAction = Schema.Union([
	Schema.Struct({ op: Schema.Literal("workspace_status") }),
	Schema.Struct({ op: Schema.Literal("operate"), connector: PreparedConnector }),
	Schema.Struct({
		op: Schema.Literal("git_commit"),
		tree: GitObjectId,
		parent: Schema.NullOr(GitObjectId),
		branch: Field,
		message: Field,
	}),
	Schema.Struct({
		op: Schema.Literal("spend"),
		connector: Schema.optionalKey(PreparedConnector),
		recipient: Field,
		amountMinor: Schema.Int.check(Schema.isGreaterThan(0)),
		currency: CurrencyCode,
		orderDigest: Field,
	}),
	Schema.Struct({
		op: Schema.Literal("send_message"),
		connector: Schema.optionalKey(PreparedConnector),
		recipient: Field,
		bodyDigest: Field,
	}),
	Schema.Struct({
		op: Schema.Literal("disclose"),
		connector: Schema.optionalKey(PreparedConnector),
		recipient: Field,
		fields: Schema.Array(Field).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
		payloadDigest: Field,
	}),
	Schema.Struct({
		op: Schema.Literal("delete_resource"),
		connector: Schema.optionalKey(PreparedConnector),
		resource: Field,
		revision: Field,
	}),
	Schema.Struct({
		op: Schema.Literal("force_push"),
		remote: Field,
		ref: Field,
		from: GitObjectId,
		to: GitObjectId,
	}),
]);
export type ExecutiveAction = typeof ExecutiveAction.Type;
export function connectorAction(quote: PreparedConnector): ExecutiveAction {
	const digest = sha256Hex(canonicalJson(quote));
	if (quote.amountMinor > 0)
		return {
			op: "spend",
			connector: quote,
			recipient: quote.merchant,
			amountMinor: quote.amountMinor,
			currency: quote.currency,
			orderDigest: digest,
		};
	if (quote.operation === "shutdown")
		return {
			op: "delete_resource",
			connector: quote,
			resource: quote.target,
			revision: quote.revision,
		};
	if (["send", "reply", "invite", "apply"].includes(quote.operation))
		return {
			op: "send_message",
			connector: quote,
			recipient: canonicalJson(quote.recipients),
			bodyDigest: digest,
		};
	if (quote.fields.length)
		return {
			op: "disclose",
			connector: quote,
			recipient: quote.merchant,
			fields: quote.fields,
			payloadDigest: digest,
		};
	return { op: "operate", connector: quote };
}
export interface EffectBinding {
	readonly scope: string;
	readonly thread: string;
	readonly generation: number;
	readonly key: string;
	readonly action: ExecutiveAction;
}
export function executiveEffectDigest(binding: EffectBinding) {
	return sha256Hex(canonicalJson(binding));
}
export const EffectApproval = Schema.Struct({
	thread: ThreadId,
	generation: PositiveInt,
	effectKey: Schema.NonEmptyString.check(Schema.isMaxLength(128)),
	action: ExecutiveAction,
	expiresMs: PositiveInt,
});
export const DecisionApproval = Schema.Struct({ option: Field, terms: EffectApproval });

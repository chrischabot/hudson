import { AccountId, HostId, ProjectId, UuidV7 } from "@hudson/protocol/ids";
import * as Schema from "effect/Schema";

export const scopeId = Schema.Union([AccountId, ProjectId]);
export const positive = Schema.Int.check(Schema.isGreaterThan(0));
export const offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
export const backupProof = Schema.Struct({ id: UuidV7, digest, spaces: Schema.NullOr(digest) });
export const signedCheckpoint = Schema.Struct({
	issuer: HostId,
	witness: HostId,
	epoch: positive,
	seq: Schema.Int,
	checkpoint: Schema.Struct({
		scope: scopeId,
		generation: positive,
		digest,
		ledger: Schema.String,
	}),
	backup: Schema.optionalKey(backupProof),
	signature: Schema.String,
});
export const publication = Schema.Struct({
	proof: signedCheckpoint,
	length: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 192 * 1024 * 1024 })),
	hash: digest,
});
export const witnessState = Schema.Struct({
	pending: Schema.Array(Schema.String),
	latest: Schema.optionalKey(signedCheckpoint),
	claimed: Schema.optionalKey(Schema.String),
});

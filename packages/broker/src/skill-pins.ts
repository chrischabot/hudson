import type { Database } from "bun:sqlite";
import { BpSkillsUnpinParams } from "@hudson/protocol/bp";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type BrokerFault, brokerPreEffectFault } from "./errors.ts";
import type { BrokerLedgerService } from "./ledger.ts";

interface SkillPin {
	readonly threadId: string;
	readonly name: string;
	readonly rev: string;
	readonly callId: string;
	readonly now: number;
}

export const pinSkill = (db: Database, pin: SkillPin) =>
	db
		.query(
			"INSERT INTO broker_skill_pin (thread_id, name, rev, call_id, pinned_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_id, name) DO NOTHING",
		)
		.run(pin.threadId, pin.name, pin.rev, pin.callId, pin.now);

export const repinSkill = (db: Database, pin: SkillPin) =>
	db
		.query(
			"UPDATE broker_skill_pin SET rev = ?, call_id = ?, pinned_at = ? WHERE thread_id = ? AND name = ?",
		)
		.run(pin.rev, pin.callId, pin.now, pin.threadId, pin.name);

export const makeSkillsUnpin =
	(ledger: BrokerLedgerService) =>
	(raw: unknown): Effect.Effect<{ readonly removed: boolean }, BrokerFault> =>
		Schema.decodeUnknownEffect(BpSkillsUnpinParams)(raw).pipe(
			Effect.mapError(() => brokerPreEffectFault("invalid", { reason: "skill_unpin_params" })),
			Effect.flatMap((params) =>
				ledger.withTx((db) => ({
					removed:
						db
							.query(
								"DELETE FROM broker_skill_pin WHERE thread_id = ? AND name = ? AND call_id = ?",
							)
							.run(params.threadId, params.name, params.callId).changes > 0,
				})),
			),
		);

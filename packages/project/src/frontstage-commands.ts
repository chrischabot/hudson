import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import { StaffId } from "@hudson/protocol/ids";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import { carryDrafts, planPage } from "./documents.ts";
import { admitPrincipal } from "./executive-grants.ts";
import type { ProjectGrantClaims } from "./home.ts";
import { writeBrief } from "./leading.ts";
import { writeLivingDocumentSync } from "./plans.ts";
import { RefusalSignal } from "./refusals.ts";
import { proposeSeatSync, transitionSeatSync } from "./staff.ts";

export const frontstageCommands = new Set([
	"prd_update",
	"checklist_update",
	"goal_update",
	"staff_hire",
	"staff_charter_update",
	"schedule_set",
	"brief_update",
	"plan_page",
]);
const key = Schema.NonEmptyString.check(Schema.isMaxLength(128));
const text = Schema.NonEmptyString.check(Schema.isMaxLength(16000));
const version = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
export const FRONTSTAGE_REFUSALS = new Set([
	"invalid_args",
	"stale_version",
	"unknown_seat",
	"idempotency_conflict",
]);
function decodeArgs<S extends Schema.ConstraintDecoder<unknown>>(
	schema: S,
	raw: unknown,
): S["Type"] {
	try {
		return Schema.decodeUnknownSync(schema)(raw);
	} catch (error) {
		throw new RefusalSignal("invalid_args", {
			detail:
				error instanceof Error ? error.message : "The arguments do not match the tool schema.",
		});
	}
}
const storedResult = (json: string) =>
	Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(JSON.parse(json));
export function withExecutiveToolReceipt<A extends object>(
	tx: SqliteSyncTx,
	grant: ProjectGrantClaims,
	op: string,
	args: unknown,
	id: string,
	apply: () => A,
) {
	admitPrincipal(tx, grant, op);
	const binding = sha256Hex(canonicalJson([grant.threadId, grant.generation, op, args]));
	const prior = tx.get<{ binding: string; result: string }>(
		"SELECT * FROM executive_tool_receipts WHERE id=?",
		id,
	);
	if (prior) {
		if (binding !== prior.binding) throw new RefusalSignal("idempotency_conflict");
		return storedResult(prior.result);
	}
	const result = apply();
	tx.run("INSERT INTO executive_tool_receipts VALUES(?,?,?)", id, binding, canonicalJson(result));
	return result;
}

export function applyFrontstageCommand(
	tx: SqliteSyncTx,
	grant: ProjectGrantClaims,
	op: string,
	args: unknown,
	id: string,
	now: number,
) {
	const apply = () => {
		if (op === "brief_update") return writeBrief(tx, args, now);
		if (op === "plan_page") return planPage(tx, args, now);
		if (op === "schedule_set") {
			const q = decodeArgs(
				Schema.Struct({
					id: key,
					firstMs: version,
					intervalMs: Schema.Int.check(
						Schema.isBetween({ minimum: 60000, maximum: 366 * 86400000 }),
					),
				}),
				args,
			);
			if (
				!tx.run(
					"UPDATE investigator_schedules SET version=version+1,next_ms=?,spec=json_set(spec,'$.firstMs',?,'$.intervalMs',?) WHERE id=? AND status<>'deleted' AND EXISTS(SELECT 1 FROM executive_principals p WHERE p.thread_id=investigator_schedules.thread AND p.generation=investigator_schedules.generation AND p.active=1)",
					q.firstMs,
					q.firstMs,
					q.intervalMs,
					q.id,
				).changes
			)
				throw new RefusalSignal("stale_grant");
			return { ...q };
		}
		if (op === "staff_hire") {
			const q = decodeArgs(
				Schema.Struct({ seatId: StaffId, roleId: key, title: Schema.optionalKey(key) }),
				args,
			);
			const r = proposeSeatSync(tx, {
				...q,
				audience: grant.audience,
				nowMs: now,
				hostId: grant.hostId,
			});
			return { seatId: r.id, state: r.state, version: r.version };
		}
		if (op === "staff_charter_update") {
			const q = decodeArgs(Schema.Struct({ seatId: key, text, expectedVersion: version }), args);
			const seat = tx.get<{ version: number; state: string }>(
				"SELECT version,state FROM staff_seats WHERE id=?",
				q.seatId,
			);
			if (!seat)
				throw new RefusalSignal("unknown_seat", {
					detail: `Staff seat ${q.seatId} does not exist in this project.`,
				});
			if (seat.version !== q.expectedVersion)
				throw new RefusalSignal("stale_version", {
					detail: `Staff seat ${q.seatId} is at version ${seat.version}, not ${q.expectedVersion}.`,
					remedy: `Retry with expectedVersion ${seat.version}.`,
					current: { seatId: q.seatId, version: seat.version },
				});
			if (
				!tx.run(
					"UPDATE staff_seats SET proposal_json=json_set(proposal_json,'$.charter',?),version=version+1,updated_at=? WHERE id=? AND version=? AND state NOT IN ('retired','archived','rejected')",
					q.text,
					now,
					q.seatId,
					q.expectedVersion,
				).changes
			)
				throw new RefusalSignal("stale_version");
			return { seatId: q.seatId, version: q.expectedVersion + 1 };
		}
		const q = decodeArgs(Schema.Struct({ text, expectedVersion: version }), args);
		const kind = op.replace("_update", "");
		const result = writeLivingDocumentSync(tx, {
			documentId: kind,
			title: kind,
			mediaType: "text/markdown",
			source: grant.threadId,
			audience: grant.audience,
			expectedVersion: q.expectedVersion,
			content: new TextEncoder().encode(q.text),
			changelog: op,
			requestId: id,
			nowMs: now,
		});
		if (op === "prd_update") carryDrafts(tx, now);
		if (op === "goal_update" && !grant.projectId.startsWith("acct_"))
			tx.run("UPDATE project_meta SET goal=?,version=version+1,updated_at=?", q.text, now);
		return result;
	};
	return withExecutiveToolReceipt(tx, grant, op, args, id, apply);
}

export function activateFrontstageHire(
	tx: SqliteSyncTx,
	grant: ProjectGrantClaims,
	id: string,
	seat: string,
	thread: string,
	now: number,
) {
	admitPrincipal(tx, grant, "staff_hire");
	const prior = tx.get<{ result: string }>(
		"SELECT result FROM executive_tool_receipts WHERE id=?",
		id,
	);
	if (!prior) throw new RefusalSignal("stale_grant");
	const receipt = storedResult(prior.result);
	if (receipt.seatId !== seat) throw new RefusalSignal("idempotency_conflict");
	if (receipt.state === "active") return receipt;
	const actor = { seatId: seat, actorId: grant.actorId, nowMs: now, hostId: grant.hostId };
	const onboarding = transitionSeatSync(tx, {
		...actor,
		expectedVersion: 1,
		toState: "onboarding",
	});
	const active = transitionSeatSync(tx, {
		...actor,
		expectedVersion: onboarding.version,
		toState: "active",
		threadId: thread,
	});
	const result = { seatId: seat, state: active.state, threadId: thread, version: active.version };
	tx.run("UPDATE executive_tool_receipts SET result=? WHERE id=?", canonicalJson(result), id);
	return result;
}

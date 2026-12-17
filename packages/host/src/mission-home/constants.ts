import { channel } from "node:diagnostics_channel";
import { LEADING_OPS, WORK_ASK_OPS } from "@hudson/project/agent-tables";
import { HostId, ThreadId } from "@hudson/protocol/ids";
import * as Schema from "effect/Schema";

export const OWNER_SEAT_OPS = new Set([
	"executive_principal_set",
	"executive_principal_revoke",
	"decision_open",
	"decision_answer",
	"decision_default",
	"project_pause",
	"project_resume",
	"project_archive",
	"staff_propose",
	"staff_transition",
	"history_read",
	"history_search",
	"connector_read",
	"connector_prepare",
	"connector_reconcile",
	"memory_write",
	"memory_read",
	"account_snapshot",
	"project_snapshot",
	"inspect_backstage",
	"fast_path_open",
	"effect_authorize",
	"effect_revoke",
	"effect_receipts",
	"mission_effect",
	"work_create",
	"work_assign",
	"work_usage",
	"work_review_assign",
	"work_close",
	"work_owner_accept",
]);

export const OWNER_OPS = new Set([
	...OWNER_SEAT_OPS,
	"project_init",
	"mission_dispatch",
	"mission_cancel",
	"mission_steer",
	"mission_timeout",
]);

export const EXECUTIVE_TOOLS = [
	"prd_update",
	"checklist_update",
	"goal_update",
	"staff_hire",
	"staff_charter_update",
	"schedule_set",
	"work_create",
	"work_assign",
	"work_review_assign",
	"work_close",
	"work_evidence",
	"strategic_candidate",
	"candidate_inbox",
	"candidate_filter",
	"candidate_promote",
	"connector_read",
	"connector_prepare",
	"connector_reconcile",
	"review_artifact",
	"work_review",
	"mission_dispatch",
	"mission_steer",
	"mission_cancel",
	"requested_briefing",
	"owner_status_update",
	"decision_propose",
	"fast_path",
	"prepare_commit",
	"fast_path_finish",
	"effect_receipts",
	"mission_effect",
	"history_read",
	"history_search",
	"account_snapshot",
	"project_snapshot",
	"inspect_backstage",
	"memory_read",
	"memory_write",
	...WORK_ASK_OPS,
	...LEADING_OPS,
] as const;

export const DIRECT_OPS = new Set([
	"fast_path",
	"prepare_commit",
	"fast_path_finish",
	"effect_receipts",
	"mission_effect",
	"fast_path_open",
	"effect_authorize",
	"effect_revoke",
]);

export const RoomSeat = Schema.Struct({
	thread: ThreadId,
	generation: Schema.Int,
	host: HostId,
	epoch: Schema.Int,
});

export const EVENT_REFUSAL_CODES: Readonly<
	Record<string, "not_found" | "conflict" | "idempotency_conflict">
> = {
	not_found: "not_found",
	stale_revision: "conflict",
	idempotency_conflict: "idempotency_conflict",
};

export const MEMBER_JOIN_SQL =
	"FROM barrier_members bm JOIN barriers b ON b.id=bm.barrier_id JOIN missions m ON m.id=b.mission_id AND m.generation=b.generation JOIN mission_placements p ON p.thread_id=bm.child_thread_id AND p.epoch=bm.expected_epoch WHERE p.thread_id=? AND p.host_id=? AND p.epoch=? AND m.current=1 AND bm.terminal_state IS NULL AND m.state NOT IN ('cancelled','superseded','settled')";

// invariant(SYS-23): read receipts and use counters never wake home subscribers, or every re-read a change triggers would trigger the next one
export const READ_BOOKKEEPING_RE =
	/^\s*(?:INSERT OR IGNORE INTO mem_read_receipts\b|UPDATE mem_entry SET use_count=use_count\+1,)/u;

export const homeReceipts = channel("hudson.home.receipt");

import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import { RefusalSignal } from "./refusals.ts";
import type { WorkItemRow } from "./work.ts";
import { reviewAssignments, reviewSlotsNeeded } from "./work-reviews.ts";

type WorkReviewPolicy = "independent" | "self_verified";

export const WORK_REVIEW_POLICIES_DDL =
	"CREATE TABLE IF NOT EXISTS work_review_policies(work_item_id TEXT PRIMARY KEY, policy TEXT NOT NULL CHECK(policy IN ('independent','self_verified'))) STRICT";

export function parseWorkReviewPolicy(raw: unknown): WorkReviewPolicy {
	if (raw === undefined || raw === null) return "independent";
	if (raw === "independent" || raw === "self_verified") return raw;
	throw new RefusalSignal("invalid_args", {
		detail: "reviewPolicy must be 'independent' or 'self_verified'.",
	});
}

export function setWorkReviewPolicySync(
	tx: SqliteSyncTx,
	workItemId: string,
	policy: WorkReviewPolicy,
): void {
	tx.exec(WORK_REVIEW_POLICIES_DDL);
	tx.run(
		`INSERT INTO work_review_policies(work_item_id, policy) VALUES(?, ?)
		 ON CONFLICT(work_item_id) DO UPDATE SET policy = excluded.policy`,
		workItemId,
		policy,
	);
}

function getWorkReviewPolicySync(
	tx: SqliteReadSyncTx | SqliteSyncTx,
	workItemId: string,
): WorkReviewPolicy {
	const hasTable = tx.get(
		"SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'work_review_policies'",
	);
	if (!hasTable) return "independent";
	const row = tx.get<{ readonly policy: string }>(
		"SELECT policy FROM work_review_policies WHERE work_item_id = ?",
		workItemId,
	);
	return row?.policy === "self_verified" ? "self_verified" : "independent";
}

// invariant(mission-control-11): every review slot needs its own current verdict. The last approval to arrive never covers for another reviewer's objection, and losing a reviewer leaves the slot open.
export function assertWorkCloseReviewPolicySync(
	tx: SqliteSyncTx,
	item: WorkItemRow,
): WorkReviewPolicy {
	const needed = reviewSlotsNeeded(tx, item);
	const assignments = reviewAssignments(tx, item);
	if (getWorkReviewPolicySync(tx, item.id) === "self_verified" && needed === 0)
		return "self_verified";
	for (let slot = 1; slot <= Math.max(needed, 1); slot += 1) {
		const assignment = assignments.find((entry) => entry.slot === slot);
		const review =
			assignment &&
			tx.get<{
				id: string;
				disposition: string;
				findings_json: string;
				caveats_json: string;
			}>(
				"SELECT * FROM work_reviews WHERE assignment_id=? AND work_revision=? ORDER BY rowid DESC LIMIT 1",
				assignment.id,
				item.revision,
			);
		if (!review || !["approved", "approved_with_caveats"].includes(review.disposition))
			throw new RefusalSignal("review_pending", {
				detail: `Work item '${item.id}' revision ${item.revision} requires an approved independent review before closure${needed > 1 ? ` in slot ${slot} of ${needed}` : ""}.`,
				current: { workItemId: item.id, revision: item.revision },
			});
		const findings = JSON.parse(review.findings_json) as readonly { readonly severity?: string }[];
		if (findings.some((f) => f.severity === "blocking"))
			throw new RefusalSignal("review_pending", {
				detail: "Blocking review findings must be resolved before closing work.",
				current: { workItemId: item.id, reviewId: review.id },
			});
		const caveats = JSON.parse(review.caveats_json) as readonly { readonly resolved?: boolean }[];
		if (caveats.some((c) => c.resolved !== true))
			throw new RefusalSignal("unresolved_caveat", {
				detail: "All review caveats must be resolved before closing work.",
				current: { workItemId: item.id, reviewId: review.id },
			});
	}
	return "independent";
}

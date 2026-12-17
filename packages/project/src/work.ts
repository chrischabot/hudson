import { canonicalJson } from "@hudson/protocol/canonical";
import {
	base64UrlDecode,
	base64UrlEncode,
	derivedKey,
	hexEncode,
	sha256,
} from "@hudson/protocol/crypto";
import type { SqliteReadSyncTx, SqliteSyncTx } from "@hudson/store/sqlite";
import * as Schema from "effect/Schema";
import type { ProjectGrantClaims } from "./home.ts";
import { RefusalSignal } from "./refusals.ts";

const REQUIRED_REPORT_HEADINGS = [
	"## Evidence",
	"## Not done",
	"## Not verified",
	"## For the manager",
] as const;

const MAX_OWNER_UPDATE_WORDS = 120;

export interface WorkItemRow {
	readonly id: string;
	readonly title: string;
	readonly brief: string;
	readonly status: string;
	readonly tier: number;
	readonly priority: number;
	readonly backlog_order: number;
	readonly assignee_seat_id: string | null;
	readonly run_id: string | null;
	readonly host_id: string | null;
	readonly revision: number;
	readonly depends_on_json: string;
	readonly wait_reason: string | null;
	readonly manager_closed_revision: number | null;
	readonly owner_accepted_revision: number | null;
	readonly version: number;
	readonly created_at: number;
	readonly updated_at: number;
}

export function createWorkItemSync(
	tx: SqliteSyncTx,
	input: {
		readonly id: string;
		readonly title: string;
		readonly brief: string;
		readonly tier?: number;
		readonly priority?: number;
		readonly backlogOrder?: number;
		readonly dependsOn?: readonly string[];
		readonly waitReason?: string | null;
		readonly nowMs: number;
	},
): WorkItemRow {
	const existing = tx.get<WorkItemRow>("SELECT * FROM work_items WHERE id = ?", input.id);
	if (existing) {
		throw new RefusalSignal("conflict", {
			detail: `Work item ${input.id} already exists.`,
			current: { workItemId: existing.id, status: existing.status, version: existing.version },
		});
	}
	const deps = input.dependsOn ?? [];
	tx.run(
		`INSERT INTO work_items(
			id, title, brief, status, tier, priority, backlog_order,
			assignee_seat_id, run_id, host_id, revision, depends_on_json,
			wait_reason, manager_closed_revision, owner_accepted_revision,
			version, created_at, updated_at
		) VALUES(?, ?, ?, 'queued', ?, ?, ?, NULL, NULL, NULL, 1, ?, ?, NULL, NULL, 1, ?, ?)`,
		input.id,
		input.title,
		input.brief,
		input.tier ?? 1,
		input.priority ?? 100,
		input.backlogOrder ?? 0,
		canonicalJson(deps),
		input.waitReason ?? null,
		input.nowMs,
		input.nowMs,
	);
	return getWorkItemOrThrow(tx, input.id);
}

export function getWorkItemOrThrow(tx: SqliteSyncTx, workItemId: string): WorkItemRow {
	const row = tx.get<WorkItemRow>("SELECT * FROM work_items WHERE id = ?", workItemId);
	if (!row) {
		throw new RefusalSignal("unknown_work_item", {
			detail: `Work item ${workItemId} does not exist.`,
		});
	}
	return row;
}

export function assignWorkItemSync(
	tx: SqliteSyncTx,
	input: {
		readonly workItemId: string;
		readonly expectedVersion: number;
		readonly seatId: string;
		readonly runId: string;
		readonly hostId: string;
		readonly nowMs: number;
	},
): WorkItemRow {
	const item = getWorkItemOrThrow(tx, input.workItemId);
	if (item.version !== input.expectedVersion) {
		throw new RefusalSignal("stale_version", {
			current: { workItemId: item.id, status: item.status, version: item.version },
		});
	}
	if (item.status === "closed" || item.status === "accepted") {
		throw new RefusalSignal("closed_work_item", {
			current: { workItemId: item.id, status: item.status },
		});
	}
	const seat = tx.get<{ readonly state: string }>(
		"SELECT state FROM staff_seats WHERE id = ?",
		input.seatId,
	);
	if (!seat) {
		throw new RefusalSignal("unknown_seat", { detail: `Unknown seat ${input.seatId}.` });
	}
	if (seat.state !== "active") {
		throw new RefusalSignal("inactive_assignee", {
			current: { seatId: input.seatId, state: seat.state },
		});
	}
	tx.run(
		`UPDATE work_items
		 SET status = 'in_progress',
			 assignee_seat_id = ?,
			 run_id = ?,
			 host_id = ?,
			 revision = revision + 1,
			 version = version + 1,
			 updated_at = ?
		 WHERE id = ?`,
		input.seatId,
		input.runId,
		input.hostId,
		input.nowMs,
		item.id,
	);
	return getWorkItemOrThrow(tx, item.id);
}

interface MonotonicUsageInput {
	readonly id: string;
	readonly workItemId: string;
	readonly actorId: string;
	readonly hostId: string;
	readonly workRevision: number;
	readonly runId: string;
	readonly tokensIn: number;
	readonly tokensOut: number;
	readonly currency: string;
	readonly spendMinor: number;
	readonly nowMs: number;
}

export function recordWorkUsageSync(tx: SqliteSyncTx, input: MonotonicUsageInput): void {
	const item = getWorkItemOrThrow(tx, input.workItemId);
	if (item.run_id !== null && item.run_id !== input.runId) {
		throw new RefusalSignal("run_identity_mismatch", {
			current: { workItemId: item.id, pinnedRunId: item.run_id },
		});
	}
	if (
		!Number.isSafeInteger(input.tokensIn) ||
		input.tokensIn < 0 ||
		!Number.isSafeInteger(input.tokensOut) ||
		input.tokensOut < 0 ||
		!Number.isSafeInteger(input.spendMinor) ||
		input.spendMinor < 0
	) {
		throw new RefusalSignal("invalid_args", {
			detail: "Usage counters and minor-unit spend must be non-negative safe integers.",
		});
	}
	const existing = tx.get<{
		readonly id: string;
		readonly tokens_in: number;
		readonly tokens_out: number;
		readonly spend_minor: number;
		readonly work_revision: number;
	}>(
		`SELECT id, tokens_in, tokens_out, spend_minor, work_revision
		 FROM work_usage WHERE work_item_id = ? AND run_id = ? AND currency = ?
		 ORDER BY recorded_at DESC LIMIT 1`,
		input.workItemId,
		input.runId,
		input.currency,
	);
	const monoIn = Math.max(input.tokensIn, existing?.tokens_in ?? 0);
	const monoOut = Math.max(input.tokensOut, existing?.tokens_out ?? 0);
	const monoSpend = Math.max(input.spendMinor, existing?.spend_minor ?? 0);
	const monoRev = Math.max(input.workRevision, existing?.work_revision ?? 1);
	if (existing) {
		tx.run(
			`UPDATE work_usage
			 SET tokens_in = ?, tokens_out = ?, spend_minor = ?, work_revision = ?, recorded_at = ?
			 WHERE id = ?`,
			monoIn,
			monoOut,
			monoSpend,
			monoRev,
			input.nowMs,
			existing.id,
		);
		return;
	}
	tx.run(
		`INSERT INTO work_usage(
			id, work_item_id, actor_id, host_id, work_revision, run_id,
			tokens_in, tokens_out, currency, spend_minor, recorded_at
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			tokens_in = MAX(work_usage.tokens_in, excluded.tokens_in),
			tokens_out = MAX(work_usage.tokens_out, excluded.tokens_out),
			spend_minor = MAX(work_usage.spend_minor, excluded.spend_minor),
			work_revision = MAX(work_usage.work_revision, excluded.work_revision),
			recorded_at = excluded.recorded_at`,
		input.id,
		input.workItemId,
		input.actorId,
		input.hostId,
		monoRev,
		input.runId,
		monoIn,
		monoOut,
		input.currency,
		monoSpend,
		input.nowMs,
	);
}

export interface ObservedRunUsageRow {
	readonly trigger: string;
	readonly model: string;
	readonly credits: number | null;
	readonly requests: number;
	readonly failedRequests: number;
	readonly inputTokens: number;
	readonly cachedInputTokens: number;
	readonly outputTokens: number;
}

export interface ObservedCommittedSpend {
	readonly currency: string;
	readonly minor: number;
}

interface RecordRunObservedInput {
	readonly projectId: string;
	readonly hostId: string;
	readonly threadId: string;
	readonly actorId?: string;
	readonly runId: string;
	readonly workItemId?: string;
	readonly phase: "started" | "ended";
	readonly usedByTriggerAndModel: readonly ObservedRunUsageRow[];
	readonly committedSpend?: readonly ObservedCommittedSpend[];
	readonly nowMs: number;
}

interface RecordedProjectTotals {
	readonly projectId: string;
	readonly credits: number;
	readonly tokens: number;
	readonly asOf: number;
}

export function recordRunObservedSync(
	tx: SqliteSyncTx,
	input: RecordRunObservedInput,
): RecordedProjectTotals {
	const resolvedWork = input.workItemId
		? getWorkItemOrThrow(tx, input.workItemId)
		: tx.get<WorkItemRow>("SELECT * FROM work_items WHERE run_id = ? LIMIT 1", input.runId);
	if (resolvedWork && resolvedWork.run_id !== null && resolvedWork.run_id !== input.runId) {
		throw new RefusalSignal("run_identity_mismatch", {
			current: { workItemId: resolvedWork.id, pinnedRunId: resolvedWork.run_id },
		});
	}
	const workItemId = resolvedWork?.id ?? input.workItemId ?? "";
	const workRevision = resolvedWork?.revision ?? 1;
	const seat = tx.get<{ readonly id: string }>(
		"SELECT id FROM staff_seats WHERE thread_id = ? ORDER BY generation DESC LIMIT 1",
		input.threadId,
	);
	const actorId = input.actorId ?? seat?.id ?? input.threadId;

	for (const row of input.usedByTriggerAndModel) {
		if (
			!Number.isSafeInteger(row.requests) ||
			row.requests < 0 ||
			!Number.isSafeInteger(row.failedRequests) ||
			row.failedRequests < 0 ||
			row.failedRequests > row.requests ||
			!Number.isSafeInteger(row.inputTokens) ||
			row.inputTokens < 0 ||
			!Number.isSafeInteger(row.cachedInputTokens) ||
			row.cachedInputTokens < 0 ||
			row.cachedInputTokens > row.inputTokens ||
			!Number.isSafeInteger(row.outputTokens) ||
			row.outputTokens < 0 ||
			(row.credits !== null && (!Number.isFinite(row.credits) || row.credits < 0))
		) {
			throw new RefusalSignal("invalid_args", {
				detail: "Run usage counters must be valid non-negative values.",
			});
		}
		tx.run(
			`INSERT INTO project_run_usage(
				host_id, thread_id, run_id, trigger, model, work_item_id,
				requests, failed_requests, input_tokens, cached_input_tokens, output_tokens,
				credits, phase, updated_at
			) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT(host_id, thread_id, run_id, trigger, model) DO UPDATE SET
				work_item_id = COALESCE(project_run_usage.work_item_id, excluded.work_item_id),
				requests = MAX(project_run_usage.requests, excluded.requests),
				failed_requests = MAX(project_run_usage.failed_requests, excluded.failed_requests),
				input_tokens = MAX(project_run_usage.input_tokens, excluded.input_tokens),
				cached_input_tokens = MAX(project_run_usage.cached_input_tokens, excluded.cached_input_tokens),
				output_tokens = MAX(project_run_usage.output_tokens, excluded.output_tokens),
				credits = CASE
					WHEN project_run_usage.credits IS NULL THEN excluded.credits
					WHEN excluded.credits IS NULL THEN project_run_usage.credits
					ELSE MAX(project_run_usage.credits, excluded.credits)
				END,
				phase = CASE WHEN project_run_usage.phase = 'ended' THEN 'ended' ELSE excluded.phase END,
				updated_at = MAX(project_run_usage.updated_at, excluded.updated_at)`,
			input.hostId,
			input.threadId,
			input.runId,
			row.trigger,
			row.model,
			workItemId || null,
			row.requests,
			row.failedRequests,
			row.inputTokens,
			row.cachedInputTokens,
			row.outputTokens,
			row.credits,
			input.phase,
			input.nowMs,
		);
	}

	const runAgg = tx.get<{ readonly tokens_in: number; readonly tokens_out: number }>(
		`SELECT COALESCE(SUM(input_tokens), 0) AS tokens_in, COALESCE(SUM(output_tokens), 0) AS tokens_out
		 FROM project_run_usage WHERE host_id = ? AND thread_id = ? AND run_id = ?`,
		input.hostId,
		input.threadId,
		input.runId,
	);
	const tokensIn = runAgg?.tokens_in ?? 0;
	const tokensOut = runAgg?.tokens_out ?? 0;
	const spendByCurrency = new Map<string, number>();
	for (const spend of input.committedSpend ?? []) {
		spendByCurrency.set(
			spend.currency,
			Math.max(spendByCurrency.get(spend.currency) ?? 0, spend.minor),
		);
	}
	if (spendByCurrency.size === 0 && (tokensIn > 0 || tokensOut > 0 || input.phase === "ended")) {
		spendByCurrency.set("USD", 0);
	}
	for (const [currency, spendMinor] of spendByCurrency) {
		const rowId = `run:${input.hostId}:${input.threadId}:${input.runId}:${currency}`;
		const existing = tx.get<{
			readonly id: string;
			readonly tokens_in: number;
			readonly tokens_out: number;
			readonly spend_minor: number;
		}>(
			`SELECT id, tokens_in, tokens_out, spend_minor FROM work_usage
			 WHERE id = ? OR (work_item_id = ? AND run_id = ? AND currency = ?)
			 ORDER BY recorded_at DESC LIMIT 1`,
			rowId,
			workItemId,
			input.runId,
			currency,
		);
		if (existing) {
			tx.run(
				"UPDATE work_usage SET work_item_id = CASE WHEN work_item_id = '' THEN ? ELSE work_item_id END, work_revision = CASE WHEN work_item_id = '' THEN ? ELSE work_revision END, actor_id = ?, tokens_in = ?, tokens_out = ?, spend_minor = ?, recorded_at = ? WHERE id = ?",
				workItemId,
				workRevision,
				actorId,
				Math.max(tokensIn, existing.tokens_in),
				Math.max(tokensOut, existing.tokens_out),
				Math.max(spendMinor, existing.spend_minor),
				input.nowMs,
				existing.id,
			);
		} else {
			tx.run(
				`INSERT INTO work_usage(
					id, work_item_id, actor_id, host_id, work_revision, run_id,
					tokens_in, tokens_out, currency, spend_minor, recorded_at
				) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				rowId,
				workItemId,
				actorId,
				input.hostId,
				workRevision,
				input.runId,
				tokensIn,
				tokensOut,
				currency,
				spendMinor,
				input.nowMs,
			);
		}
	}

	tx.run(
		"UPDATE project_meta SET op_seq = op_seq + 1, updated_at = ? WHERE id = ?",
		input.nowMs,
		input.projectId,
	);
	const totals = tx.get<{ readonly credits: number; readonly tokens: number }>(
		`SELECT COALESCE(SUM(credits), 0.0) AS credits,
		        COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens
		 FROM project_run_usage`,
	);
	const directUsage = tx.get<{ readonly tokens: number }>(
		`SELECT COALESCE(SUM(tokens_in + tokens_out), 0) AS tokens
		 FROM work_usage
		 WHERE id NOT LIKE 'run:%'`,
	);
	return {
		projectId: input.projectId,
		credits: totals?.credits ?? 0,
		tokens: (totals?.tokens ?? 0) + (directUsage?.tokens ?? 0),
		asOf: input.nowMs,
	};
}

const reviewText = Schema.NonEmptyString.check(Schema.isMaxLength(2048));
export const ReviewVerdict = Schema.Struct({
	disposition: Schema.Literals(["approved", "changes_requested", "approved_with_caveats"]),
	findings: Schema.Array(
		Schema.Struct({
			id: reviewText,
			severity: Schema.Literals(["blocking", "non_blocking"]),
			consequence: reviewText,
			reproduction: reviewText,
			location: reviewText,
		}),
	).check(Schema.isMaxLength(64)),
	caveats: Schema.Array(
		Schema.Struct({ id: reviewText, summary: reviewText, resolved: Schema.Boolean }),
	).check(Schema.isMaxLength(64)),
});

export function checkWorkSeat(tx: SqliteSyncTx, grant: ProjectGrantClaims) {
	if (
		grant.seat !== "staff" ||
		!grant.seatId ||
		!grant.generation ||
		!tx.get(
			"SELECT 1 FROM staff_seats WHERE id=? AND generation=? AND thread_id=? AND state='active'",
			grant.seatId,
			grant.generation,
			grant.threadId,
		)
	)
		throw new RefusalSignal("invalid_grant");
	return grant.seatId;
}

export function verifyEvidenceBytes(encoded: unknown, digest: unknown) {
	if (
		typeof encoded !== "string" ||
		!encoded.length ||
		encoded.length > 32768 ||
		encoded.length % 4 === 1 ||
		typeof digest !== "string" ||
		!/^[0-9a-f]{64}$/u.test(digest) ||
		!/^[A-Za-z0-9_-]+$/u.test(encoded)
	)
		throw new RefusalSignal("missing_evidence");
	const bytes = base64UrlDecode(encoded);
	if (base64UrlEncode(bytes) !== encoded || hexEncode(sha256(bytes)) !== digest)
		throw new RefusalSignal("stale_evidence");
	return bytes.length;
}

export function runnerEvidenceAssignment(
	tx: SqliteReadSyncTx,
	work: string,
	thread: string,
	host: string,
	epoch: number,
	generation: number,
) {
	return tx.get<{
		seat: string;
		generation: number;
		revision: number;
		run: string;
		homeEpoch: number;
	}>(
		"SELECT s.id AS seat,s.generation,w.revision,w.run_id AS run,h.home_epoch AS homeEpoch FROM work_items w JOIN mission_work_items i ON i.work=w.id JOIN missions m ON m.id=i.mission AND m.generation=i.generation JOIN barriers b ON b.mission_id=m.id AND b.generation=m.generation JOIN barrier_members bm ON bm.barrier_id=b.id AND bm.child_run_id=w.run_id JOIN staff_seats s ON s.id=w.assignee_seat_id AND s.id=json_extract(bm.contract_json,'$.standingSeat.id') AND s.generation=json_extract(bm.contract_json,'$.standingSeat.generation') JOIN mission_placements p ON p.thread_id=s.thread_id AND p.host_id=s.host_id AND p.epoch=bm.expected_epoch JOIN project_meta h WHERE w.id=? AND w.status='in_progress' AND s.thread_id=? AND s.host_id=? AND p.epoch=? AND bm.child_thread_id=s.thread_id AND bm.terminal_state IS NULL AND s.state='active' AND m.current=1 AND m.generation=? AND m.state IN ('reserved','running','waiting')",
		work,
		thread,
		host,
		epoch,
		generation,
	);
}

interface IndependentReviewInput {
	readonly reviewId: string;
	readonly assignmentId: string;
	readonly workItemId: string;
	readonly workRevision: number;
	readonly reviewerSeatId: string;
	readonly disposition: "approved" | "changes_requested" | "approved_with_caveats";
	readonly findings: readonly {
		readonly id: string;
		readonly severity: "blocking" | "non_blocking";
		readonly consequence: string;
		readonly reproduction: string;
		readonly location: string;
	}[];
	readonly caveats: readonly {
		readonly id: string;
		readonly summary: string;
		readonly resolved: boolean;
	}[];
	readonly nowMs: number;
}

export function recordIndependentReviewSync(tx: SqliteSyncTx, input: IndependentReviewInput): void {
	const item = getWorkItemOrThrow(tx, input.workItemId);
	if (item.assignee_seat_id === input.reviewerSeatId) {
		throw new RefusalSignal("invalid_review", {
			detail: "Independent review cannot be submitted by the work item assignee.",
		});
	}
	if (item.revision !== input.workRevision) {
		throw new RefusalSignal("stale_review", {
			current: { workItemId: item.id, revision: item.revision },
		});
	}
	const seenFindingKeys = new Set<string>();
	for (const f of input.findings) {
		const key = `${f.location}::${f.consequence}`;
		if (seenFindingKeys.has(key)) {
			throw new RefusalSignal("duplicate_finding", {
				detail: `Duplicate finding at ${f.location}.`,
			});
		}
		seenFindingKeys.add(key);
	}
	tx.run(
		`INSERT INTO work_reviews(
			id, work_item_id, work_revision, reviewer_seat_id, disposition,
			findings_json, caveats_json, dispute_json, version, created_at, updated_at,assignment_id
		) VALUES(?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, ?,?)`,
		input.reviewId,
		input.workItemId,
		input.workRevision,
		input.reviewerSeatId,
		input.disposition,
		canonicalJson(input.findings),
		canonicalJson(input.caveats),
		input.nowMs,
		input.nowMs,
		input.assignmentId,
	);
}

export function recordReviewDisputeSync(
	tx: SqliteSyncTx,
	input: {
		readonly reviewId: string;
		readonly expectedVersion: number;
		readonly findingId: string;
		readonly raisedBy: string;
		readonly rationale: string;
		readonly nowMs: number;
	},
): void {
	const row = tx.get<{
		readonly id: string;
		readonly findings_json: string;
		readonly version: number;
	}>("SELECT id, findings_json, version FROM work_reviews WHERE id = ?", input.reviewId);
	if (!row) {
		throw new RefusalSignal("not_reviewing", { detail: `Unknown review ${input.reviewId}.` });
	}
	if (row.version !== input.expectedVersion) {
		throw new RefusalSignal("stale_version", {
			current: { reviewId: row.id, version: row.version },
		});
	}
	const findings = JSON.parse(row.findings_json) as readonly { readonly id: string }[];
	if (!findings.some((f) => f.id === input.findingId)) {
		throw new RefusalSignal("unknown_finding", {
			detail: `Finding ${input.findingId} not present in review ${input.reviewId}.`,
		});
	}
	const dispute = {
		findingId: input.findingId,
		raisedBy: input.raisedBy,
		rationale: input.rationale,
		raisedAt: input.nowMs,
	};
	tx.run(
		"UPDATE work_reviews SET dispute_json = ?, version = version + 1, updated_at = ? WHERE id = ?",
		canonicalJson(dispute),
		input.nowMs,
		input.reviewId,
	);
}

interface StaffReportValidationResult {
	readonly valid: boolean;
	readonly effectiveStatus: "done" | "progress";
	readonly downgraded: boolean;
	readonly missingHeadings: readonly string[];
	readonly downgradeReason?: string;
}

export function validateStaffReport(input: {
	readonly claimedStatus: "done" | "progress";
	readonly body: string;
	readonly evidenceIds: readonly string[];
}): StaffReportValidationResult {
	const lines = input.body.replaceAll("\r\n", "\n").split("\n");
	const headingPositions = new Map<string, number>();
	const headingLineOrder: { readonly heading: string; readonly lineIndex: number }[] = [];
	const requiredSet = new Set<string>(REQUIRED_REPORT_HEADINGS);
	let inFence = false;

	for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
		const rawLine = lines[lineIdx] ?? "";
		if (/^```/u.test(rawLine.trimStart())) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const trimmedRight = rawLine.replace(/[ \t]+$/u, "");
		if (requiredSet.has(trimmedRight) && !headingPositions.has(trimmedRight)) {
			headingPositions.set(trimmedRight, lineIdx);
			headingLineOrder.push({ heading: trimmedRight, lineIndex: lineIdx });
		}
	}

	const missingHeadings: string[] = [];
	const sectionBodies = new Map<string, string>();
	for (const heading of REQUIRED_REPORT_HEADINGS) {
		const startLine = headingPositions.get(heading);
		if (startLine === undefined) {
			missingHeadings.push(heading);
			continue;
		}
		let endLine = lines.length;
		for (const other of headingLineOrder) {
			if (other.lineIndex > startLine && other.lineIndex < endLine) {
				endLine = other.lineIndex;
			}
		}
		sectionBodies.set(
			heading,
			lines
				.slice(startLine + 1, endLine)
				.join("\n")
				.trim(),
		);
	}

	const notDoneSection = (sectionBodies.get("## Not done") ?? "").toLowerCase();
	const hasUnfinished =
		notDoneSection.length > 0 &&
		notDoneSection !== "none" &&
		notDoneSection !== "none." &&
		notDoneSection !== "- none" &&
		notDoneSection !== "n/a";

	if (input.claimedStatus === "done") {
		if (input.evidenceIds.length === 0) {
			return {
				valid: missingHeadings.length === 0,
				effectiveStatus: "progress",
				downgraded: true,
				missingHeadings,
				downgradeReason: "missing_evidence",
			};
		}
		if (hasUnfinished) {
			return {
				valid: missingHeadings.length === 0,
				effectiveStatus: "progress",
				downgraded: true,
				missingHeadings,
				downgradeReason: "unfinished_work",
			};
		}
	}

	return {
		valid: missingHeadings.length === 0,
		effectiveStatus: input.claimedStatus,
		downgraded: false,
		missingHeadings,
	};
}

export function quantizeScorecardBand(credits: number): number {
	if (!Number.isFinite(credits) || credits <= 0) return 0;
	return 1.05 ** Math.round(Math.log(credits) / Math.log(1.05));
}

function countProseWords(text: string): number {
	const stripped = text.trim();
	if (stripped.length === 0) return 0;
	return stripped.split(/\s+/u).length;
}

export function validateOwnerStatusUpdate(headline: string, prose: string): void {
	if (!headline.trim() || headline.includes("\n")) {
		throw new RefusalSignal("invalid_headline", {
			detail: "Status update headline must be a single non-empty line.",
		});
	}
	const words = countProseWords(prose);
	if (words > MAX_OWNER_UPDATE_WORDS) {
		throw new RefusalSignal("update_too_long", {
			detail: `Status update prose has ${words} words, exceeding the ${MAX_OWNER_UPDATE_WORDS}-word limit.`,
			current: { wordCount: words, maxWords: MAX_OWNER_UPDATE_WORDS },
		});
	}
}

interface CsvTxnRow {
	readonly id: string;
	readonly date: string;
	readonly currency: string;
	readonly amountMinor: number;
	readonly reference: string;
}

interface CurrencyReconciliationResult {
	readonly currency: string;
	readonly openingMinor: number;
	readonly closingMinor: number;
	readonly bankNetMinor: number;
	readonly ledgerNetMinor: number;
	readonly statementMatchesBank: boolean;
	readonly differenceMinor: number;
	readonly matched: readonly {
		readonly bankId: string;
		readonly ledgerId: string;
		readonly amountMinor: number;
	}[];
	readonly bankOnly: readonly CsvTxnRow[];
	readonly ledgerOnly: readonly CsvTxnRow[];
	readonly unresolvedTies: readonly {
		readonly bankRows: readonly CsvTxnRow[];
		readonly ledgerRows: readonly CsvTxnRow[];
		readonly amountMinor: number;
	}[];
}

function parseCsvRecords(csv: string): readonly (readonly string[])[] {
	const records: string[][] = [];
	let row: string[] = [];
	let field = "";
	let inQuotes = false;
	let i = 0;
	const len = csv.length;

	while (i < len) {
		const ch = csv[i] ?? "";
		if (inQuotes) {
			if (ch === '"') {
				if (csv[i + 1] === '"') {
					field += '"';
					i += 2;
					continue;
				}
				inQuotes = false;
				i += 1;
				continue;
			}
			field += ch;
			i += 1;
			continue;
		}
		if (ch === '"' && field.trim().length === 0) {
			inQuotes = true;
			field = "";
			i += 1;
			continue;
		}
		if (ch === ",") {
			row.push(field.trim());
			field = "";
			i += 1;
			continue;
		}
		if (ch === "\r" || ch === "\n") {
			if (ch === "\r" && csv[i + 1] === "\n") {
				i += 2;
			} else {
				i += 1;
			}
			row.push(field.trim());
			field = "";
			if (row.some((c) => c.length > 0)) {
				records.push(row);
			}
			row = [];
			continue;
		}
		field += ch;
		i += 1;
	}
	if (inQuotes) {
		throw new RefusalSignal("invalid_args", { detail: "Unterminated quoted CSV field." });
	}
	if (field.length > 0 || row.length > 0) {
		row.push(field.trim());
		if (row.some((c) => c.length > 0)) {
			records.push(row);
		}
	}
	return records.slice(1);
}

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function parseBigIntMinor(raw: string, label: string): bigint {
	if (!/^-?\d+$/u.test(raw)) {
		throw new RefusalSignal("invalid_args", {
			detail: `Non-integer minor unit '${raw}' in ${label}.`,
		});
	}
	return BigInt(raw);
}

function safeBigIntToNumber(value: bigint, label: string): number {
	if (value > MAX_SAFE_BIGINT || value < MIN_SAFE_BIGINT) {
		throw new RefusalSignal("invalid_args", {
			detail: `Minor unit overflow '${value.toString()}' in ${label}.`,
		});
	}
	return Number(value);
}

interface IndexedTxnRow {
	readonly rowKey: string;
	readonly row: CsvTxnRow;
	readonly amountBigInt: bigint;
}

interface IndexedStatementRow {
	readonly currency: string;
	readonly openingBigInt: bigint;
	readonly closingBigInt: bigint;
}

export function reconcileThreeCsvs(
	bankCsv: string,
	ledgerCsv: string,
	statementCsv: string,
): readonly CurrencyReconciliationResult[] {
	const bankRows: IndexedTxnRow[] = parseCsvRecords(bankCsv).map((cols, idx) => {
		const amountBigInt = parseBigIntMinor(cols[3] ?? "", "bank.csv");
		const rawId = cols[0] ?? "";
		return {
			rowKey: `bank#${idx}`,
			amountBigInt,
			row: {
				id: rawId.length > 0 ? rawId : `bank#${idx + 1}`,
				date: cols[1] ?? "",
				currency: (cols[2] ?? "").toUpperCase(),
				amountMinor: safeBigIntToNumber(amountBigInt, "bank.csv"),
				reference: cols[4] ?? "",
			},
		};
	});
	const ledgerRows: IndexedTxnRow[] = parseCsvRecords(ledgerCsv).map((cols, idx) => {
		const amountBigInt = parseBigIntMinor(cols[3] ?? "", "ledger.csv");
		const rawId = cols[0] ?? "";
		return {
			rowKey: `ledger#${idx}`,
			amountBigInt,
			row: {
				id: rawId.length > 0 ? rawId : `ledger#${idx + 1}`,
				date: cols[1] ?? "",
				currency: (cols[2] ?? "").toUpperCase(),
				amountMinor: safeBigIntToNumber(amountBigInt, "ledger.csv"),
				reference: cols[4] ?? "",
			},
		};
	});
	const statementRows: IndexedStatementRow[] = parseCsvRecords(statementCsv).map((cols) => ({
		currency: (cols[0] ?? "").toUpperCase(),
		openingBigInt: parseBigIntMinor(cols[1] ?? "", "statement.csv opening"),
		closingBigInt: parseBigIntMinor(cols[2] ?? "", "statement.csv closing"),
	}));

	const currencies = [
		...new Set([
			...statementRows.map((s) => s.currency),
			...bankRows.map((b) => b.row.currency),
			...ledgerRows.map((l) => l.row.currency),
		]),
	].sort();

	const results: CurrencyReconciliationResult[] = [];
	for (const currency of currencies) {
		const stmt = statementRows.find((s) => s.currency === currency) ?? {
			currency,
			openingBigInt: 0n,
			closingBigInt: 0n,
		};
		const cBank = bankRows.filter((b) => b.row.currency === currency);
		const cLedger = ledgerRows.filter((l) => l.row.currency === currency);

		const matched: {
			readonly bankId: string;
			readonly ledgerId: string;
			readonly amountMinor: number;
		}[] = [];
		const usedBank = new Set<string>();
		const usedLedger = new Set<string>();

		for (const b of cBank) {
			if (b.row.reference.length === 0) continue;
			const exactCandidates = cLedger.filter(
				(l) =>
					!usedLedger.has(l.rowKey) &&
					l.row.date === b.row.date &&
					l.amountBigInt === b.amountBigInt &&
					l.row.reference === b.row.reference,
			);
			const chosen = exactCandidates[0];
			if (chosen) {
				usedBank.add(b.rowKey);
				usedLedger.add(chosen.rowKey);
				matched.push({
					bankId: b.row.id,
					ledgerId: chosen.row.id,
					amountMinor: b.row.amountMinor,
				});
			}
		}

		const remBank = cBank.filter((b) => !usedBank.has(b.rowKey));
		const remLedger = cLedger.filter((l) => !usedLedger.has(l.rowKey));
		const unresolvedTies: {
			readonly bankRows: readonly CsvTxnRow[];
			readonly ledgerRows: readonly CsvTxnRow[];
			readonly amountMinor: number;
		}[] = [];

		const bankByDateAmount = new Map<string, IndexedTxnRow[]>();
		for (const b of remBank) {
			const key = `${b.row.date}|${b.amountBigInt.toString()}`;
			const arr = bankByDateAmount.get(key) ?? [];
			arr.push(b);
			bankByDateAmount.set(key, arr);
		}
		const ledgerByDateAmount = new Map<string, IndexedTxnRow[]>();
		for (const l of remLedger) {
			const key = `${l.row.date}|${l.amountBigInt.toString()}`;
			const arr = ledgerByDateAmount.get(key) ?? [];
			arr.push(l);
			ledgerByDateAmount.set(key, arr);
		}

		for (const [key, bGroup] of bankByDateAmount.entries()) {
			const lGroup = ledgerByDateAmount.get(key);
			const [bFirst] = bGroup;
			const [lFirst] = lGroup ?? [];
			if (!bFirst || !lGroup || !lFirst) continue;
			if (bGroup.length === 1 && lGroup.length === 1) {
				if (
					bFirst.row.reference.length === 0 ||
					lFirst.row.reference.length === 0 ||
					bFirst.row.reference === lFirst.row.reference
				) {
					usedBank.add(bFirst.rowKey);
					usedLedger.add(lFirst.rowKey);
					matched.push({
						bankId: bFirst.row.id,
						ledgerId: lFirst.row.id,
						amountMinor: bFirst.row.amountMinor,
					});
					continue;
				}
			}
			for (const b of bGroup) usedBank.add(b.rowKey);
			for (const l of lGroup) usedLedger.add(l.rowKey);
			unresolvedTies.push({
				bankRows: bGroup.map((b) => b.row),
				ledgerRows: lGroup.map((l) => l.row),
				amountMinor: bFirst.row.amountMinor,
			});
		}

		const bankOnly = cBank.filter((b) => !usedBank.has(b.rowKey)).map((b) => b.row);
		const ledgerOnly = cLedger.filter((l) => !usedLedger.has(l.rowKey)).map((l) => l.row);
		let bankNetBigInt = 0n;
		for (const row of cBank) bankNetBigInt += row.amountBigInt;
		let ledgerNetBigInt = 0n;
		for (const row of cLedger) ledgerNetBigInt += row.amountBigInt;

		const openingMinor = safeBigIntToNumber(stmt.openingBigInt, `${currency} opening`);
		const closingMinor = safeBigIntToNumber(stmt.closingBigInt, `${currency} closing`);
		const bankNetMinor = safeBigIntToNumber(bankNetBigInt, `${currency} bank net`);
		const ledgerNetMinor = safeBigIntToNumber(ledgerNetBigInt, `${currency} ledger net`);
		const differenceMinor = safeBigIntToNumber(
			bankNetBigInt - ledgerNetBigInt,
			`${currency} difference`,
		);

		results.push({
			currency,
			openingMinor,
			closingMinor,
			bankNetMinor,
			ledgerNetMinor,
			statementMatchesBank: stmt.openingBigInt + bankNetBigInt === stmt.closingBigInt,
			differenceMinor,
			matched,
			bankOnly,
			ledgerOnly,
			unresolvedTies,
		});
	}
	return results;
}

type PublishingPostStatus = "draft" | "scheduled" | "published" | "unknown";

interface KeyedPublishingPost {
	readonly idempotencyKey: string;
	readonly destination: string;
	readonly scheduledAt: string;
	readonly body: string;
	readonly bodyDigest: string;
	readonly status: PublishingPostStatus;
	readonly providerPostId?: string;
	readonly callbackCount: number;
	readonly authorizationCardsIssued: number;
}

export class KeyedPublishingLedger {
	private readonly posts = new Map<string, KeyedPublishingPost>();

	deriveKey(destination: string, scheduledAt: string, body: string): string {
		const bodyDigest = hexEncode(sha256(new TextEncoder().encode(body)));
		return derivedKey("hudson/project/publish/v1", destination, scheduledAt, bodyDigest);
	}

	stage(
		destination: string,
		scheduledAt: string,
		body: string,
		initial: "draft" | "scheduled" = "scheduled",
	): KeyedPublishingPost {
		const idempotencyKey = this.deriveKey(destination, scheduledAt, body);
		const existing = this.posts.get(idempotencyKey);
		if (existing) return existing;
		const post: KeyedPublishingPost = {
			idempotencyKey,
			destination,
			scheduledAt,
			body,
			bodyDigest: hexEncode(sha256(new TextEncoder().encode(body))),
			status: initial,
			callbackCount: 0,
			authorizationCardsIssued: 0,
		};
		this.posts.set(idempotencyKey, post);
		return post;
	}

	markUnknownOnLostResponse(idempotencyKey: string): KeyedPublishingPost {
		const existing = this.posts.get(idempotencyKey);
		if (!existing) throw new RefusalSignal("not_found");
		if (existing.status === "published") return existing;
		const updated: KeyedPublishingPost = { ...existing, status: "unknown" };
		this.posts.set(idempotencyKey, updated);
		return updated;
	}

	publishWithCallback(
		idempotencyKey: string,
		providerExecute: (key: string) => {
			readonly providerPostId: string;
			readonly lostResponse?: boolean;
		},
	): KeyedPublishingPost {
		const existing = this.posts.get(idempotencyKey);
		if (!existing) throw new RefusalSignal("not_found");
		if (existing.status === "published" && existing.providerPostId !== undefined) {
			const deduped: KeyedPublishingPost = {
				...existing,
				callbackCount: existing.callbackCount + 1,
			};
			this.posts.set(idempotencyKey, deduped);
			return deduped;
		}
		const res = providerExecute(idempotencyKey);
		if (res.lostResponse === true) {
			const unknownPost: KeyedPublishingPost = {
				...existing,
				status: "unknown",
				callbackCount: existing.callbackCount + 1,
			};
			this.posts.set(idempotencyKey, unknownPost);
			return unknownPost;
		}
		const published: KeyedPublishingPost = {
			...existing,
			status: "published",
			providerPostId: res.providerPostId,
			callbackCount: existing.callbackCount + 1,
		};
		this.posts.set(idempotencyKey, published);
		return published;
	}

	list(): readonly KeyedPublishingPost[] {
		return [...this.posts.values()];
	}
}

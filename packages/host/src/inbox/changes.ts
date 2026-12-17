import type { HomeMission } from "@hudson/project/inbox";
import type { InboxEvidence } from "@hudson/protocol/ssp/inbox";
import type { ReviewChange, ReviewJob } from "@hudson/protocol/ssp/review";
import type { DraftItem, HomeFacts } from "./projection.ts";

const plural = (count: number, one: string, many: string) => (count === 1 ? one : many);

const asks = ({ changes, output, state }: ReviewJob): string => {
	const count = changes.length;
	const done = changes.filter((change) => change.outcome === "applied").length;
	if (state === "waiting") return `Sent ${count} ${plural(count, "change", "changes")}. Starting.`;
	if (state === "working")
		return `Making ${plural(count, "the change", `the ${count} changes`)} you asked for.`;
	if (state === "stopped") return "Stopped before the changes were finished.";
	if (output === null) return "Your agents finished, but no new version came back.";
	const open = state === "returned";
	return done === count
		? `${plural(count, "Your change is", `All ${count} changes are`)} in.${open ? " Does it look right?" : ""}`
		: done === 0
			? `None of your changes are in.${open ? " See what happened?" : ""}`
			: `${done} of ${count} changes are in.${open ? " See what’s left?" : ""}`;
};

const CLOSED: Readonly<Partial<Record<ReviewJob["state"], string>>> = {
	accepted: "You accepted the new version",
	revised: "You asked for more changes",
	set_aside: "Set aside",
	stopped: "Stopped",
};

const PROBLEM: Readonly<Partial<Record<ReviewChange["outcome"], string>>> = {
	skipped: "Skipped",
	blocked: "Blocked",
	failed: "Didn’t work",
	unreported: "No result reported",
};

const problems = (job: ReviewJob, source: string): readonly InboxEvidence[] =>
	job.state === "returned"
		? job.changes.flatMap((change): InboxEvidence[] => {
				const problem = PROBLEM[change.outcome];
				return problem
					? [
							{
								kind: "exception",
								label: `${problem}: ${change.text}`,
								detail: change.detail,
								state: change.outcome === "unreported" ? "missing" : "failed",
								at: job.settledAt,
								source,
							},
						]
					: [];
			})
		: [];

const checks = (job: ReviewJob, source: string): readonly InboxEvidence[] =>
	job.checks.map((check) => ({
		kind: "review",
		label: check.finished ? "Another agent checked it" : "A check didn’t finish",
		detail: check.summary,
		state: check.finished ? "reported" : "failed",
		at: job.settledAt,
		source,
	}));

export function changeItem(
	home: HomeFacts,
	mission: HomeMission,
	job: ReviewJob,
	base: DraftItem,
): DraftItem {
	const closed = CLOSED[job.state] ?? null;
	const ready = job.state === "returned";
	const settledAt = job.settledAt ?? mission.updatedAt;
	return {
		...base,
		kind: ready ? "review" : "mission",
		tab: closed !== null ? "closed" : ready ? "needs_you" : "in_progress",
		revision: mission.revision + (job.state === "stopped" || closed === null ? 0 : 1),
		subject: job.title,
		ask: asks(job),
		status: closed ?? (ready ? "Ready to check" : "In progress"),
		disposition: closed,
		readyAt: ready ? settledAt : job.sentAt,
		updatedAt: closed !== null || ready ? settledAt : mission.updatedAt,
		rank: {
			...base.rank,
			actionable: ready,
			reviewAssigned: ready,
			waitingSince: ready ? settledAt : job.sentAt,
		},
		body: job.summary ? [job.summary] : [],
		evidence: [...problems(job, mission.id), ...checks(job, mission.id)],
		action: ready
			? {
					kind: "review",
					source: home.scope as ReviewJob["source"],
					jobId: job.jobId,
					output: job.output,
				}
			: null,
		artifacts: [job.output ?? job.base],
		change: job,
	};
}

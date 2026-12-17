import { describeArtifact, readArtifact } from "@hudson/project/artifacts";
import { dispatchChanges, orchestratorOf } from "@hudson/project/review-dispatch";
import { acceptChanges, heldReason, homeJobs, settleJob } from "@hudson/project/reviews";
import { ulidFromUuid } from "@hudson/shared/identity";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import { HostCallError } from "../errors.ts";

type Request = Parameters<typeof acceptChanges>[2];

export const versionGone = () =>
	new HostCallError({ code: "not_found", message: "This version is no longer available to you." });

export function applyAtHome(
	tx: SqliteSyncTx,
	input: Pick<Request, "jobId" | "notes" | "shared" | "source"> & {
		readonly digest: string;
		readonly owner: string;
		readonly hostId: string;
	},
	nowMs: number,
) {
	const { digest, hostId, owner, ...request } = input;
	const { jobId, source } = request;
	const found = readArtifact(tx, digest);
	if (!found) throw versionGone();
	const jobs = homeJobs(tx, owner, source);
	const ops = orchestratorOf(tx, source);
	const missionId = ulidFromUuid(jobId);
	const { created, row } = acceptChanges(
		tx,
		owner,
		{ ...request, artifact: describeArtifact(source, found), missionId },
		heldReason(jobs, digest) ?? (ops ? null : "Your agents aren’t ready on this project yet."),
		nowMs,
	);
	if (!created || !ops) return;
	for (const job of jobs)
		if (job.output === digest && job.state === "returned") settleJob(tx, job, "revised", nowMs);
	dispatchChanges(tx, { ...row, mission_id: missionId }, ops, hostId, nowMs);
}

import { expect, test } from "bun:test";
import { executive, homeOps } from "../driver/executive.ts";
import { until } from "../driver/host.ts";
import { profileId, projectId } from "../driver/mission.ts";

test("AU-12: a work assignment made while the staff host is offline reaches the staff thread on that host on the retry backoff once it returns, exactly once", async () => {
	await using stack = new AsyncDisposableStack();
	const { home, hosts } = await executive(stack, {
		hosts: 2,
		script: () => "Reading the assignment now.",
	});
	const worker = hosts[1];
	if (!worker) throw new Error("Expected a staff host");
	const ops = homeOps(home, projectId);
	const seatId = "st_01J9MANT0000000000000000A2";
	const threadId = "thr_01J9MANT0000000000000000A2";
	await worker.call("thread.create", {
		projectId,
		threadId,
		role: "staff",
		staffId: seatId,
		inferenceProfileId: profileId,
	});
	await ops.result("staff_propose", { seatId, roleId: "backend-engineer", hostId: worker.hostId });
	await ops.result("staff_transition", { seatId, toState: "onboarding", expectedVersion: 1 });
	await ops.result("staff_transition", {
		seatId,
		toState: "active",
		expectedVersion: 2,
		threadId,
		hostId: worker.hostId,
	});

	await worker.crash();
	const workItemId = "work-a12-export";
	const created = await ops.result<{ version: number }>("work_create", {
		workItemId,
		title: "Wire the CSV export button",
		brief: "Add the export action to the reports toolbar",
	});
	await ops.result("work_assign", {
		workItemId,
		expectedVersion: created.version,
		seatId,
		runId: "run-a12",
	});
	await Bun.sleep(1_500);
	await worker.restart();

	const assignmentText = `Assignment: Wire the CSV export button. Read work item ${workItemId}, brief revision`;
	const assignments = async () =>
		(
			(await worker.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			})) as { readonly entries: readonly unknown[] }
		).entries.filter((entry) => JSON.stringify(entry).includes(assignmentText));
	const delivered = await until(async () => {
		const found = await assignments();
		return found.length > 0 ? found : undefined;
	}, 20_000);
	expect(JSON.stringify(delivered[0])).toContain(workItemId);

	await Promise.all([home.advance(60_001), worker.advance(60_001)]);
	await Bun.sleep(1_000);
	expect(await assignments()).toHaveLength(1);
}, 120_000);

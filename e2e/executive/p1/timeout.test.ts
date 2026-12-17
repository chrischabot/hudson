import { expect, test } from "bun:test";
import { viewMissionBriefing } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { startMissionProject } from "../driver/mission.ts";
import { receiptLink } from "../fixtures/receipt-link.ts";
import { startResponses } from "../fixtures/responses.ts";

test("J23 a parked Mission reports both the succeeded sibling and the timed out worker after runner loss", async () => {
	await using clean = new AsyncDisposableStack();
	const release = Promise.withResolvers<void>();
	const link = await receiptLink(clean);
	let round = 0,
		remote = "",
		lateHost = "",
		parkedAt = 0,
		resumedAt = 0;
	const { dispatchFromRoom, endpoint, requests } = startResponses(async (body) => {
		const prompt = JSON.stringify(body.input);
		if (String(body.instructions).includes("Execute the assigned mission")) {
			if (round++ === 0)
				return [
					{
						name: "spawn_agent",
						id: "quick",
						args: { message: "Quick sibling", target_host: remote, write_paths: ["docs"] },
					},
					{
						name: "spawn_agent",
						id: "slow",
						args: { message: "Delayed sibling", target_host: lateHost, write_paths: ["app"] },
					},
				];
			if (round === 2) {
				parkedAt = Date.now();
				return [{ name: "await", id: "seal-all", args: { mode: "all", timeout_s: 5 } }];
			}
			resumedAt = Date.now();
			return prompt.includes("succeeded") && prompt.includes("timed_out")
				? "One succeeded and one timed out."
				: "Partial outcomes are missing.";
		}
		if (prompt.includes("Delayed sibling")) await release.promise;
		return "Worker complete.";
	});
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 3, (src, dst, socket) =>
		src === 2 && dst === 0 ? link.route(socket) : socket,
	);
	clean.defer(() => release.resolve());
	const [, worker, lateHostHost] = project.hosts;
	if (!worker || !lateHostHost) throw new Error("Missing worker host");
	remote = worker.hostId;
	lateHost = lateHostHost.hostId;
	const { id, thread } = await dispatchFromRoom(clean, project.home, "Observe both outcomes");
	await until(async () => {
		if (!parkedAt) return;
		const entries = await project.home.call("thread.entries", {
			thread,
			conversation: "active",
			bodies: "full",
		});
		return JSON.stringify(entries).includes('"disposition":"waiting"') ||
			JSON.stringify(entries).includes('\\"disposition\\":\\"waiting\\"')
			? true
			: undefined;
	});
	const status = await project.home.call("thread.get", { threadId: thread });
	const runner = status.activeRunner as { pid: number };
	process.kill(runner.pid, "SIGKILL");
	release.resolve();
	await link.arrived;
	const result = await project.briefing("One succeeded and one timed out.");
	await viewMissionBriefing(clean, project.home, "One succeeded and one timed out.");
	expect(resumedAt - parkedAt).toBeGreaterThanOrEqual(5000);
	expect(JSON.stringify(result).match(/"outcome_summary"/g)).toHaveLength(1);
	const late = await link.replay();
	expect(late.result).toMatchObject({ disposition: "obsolete" });
	link.unblock();
	await until(async () =>
		requests.some((r) => JSON.stringify(JSON.parse(r).input).includes("settled") && r.includes(id))
			? true
			: undefined,
	);
	expect(JSON.stringify(await project.events()).match(/"outcome_summary"/g)).toHaveLength(1);
}, 35000);

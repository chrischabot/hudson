import { expect, test } from "bun:test";
import { viewMissionBriefing } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { startMissionProject } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

test("J28 a rate-limited swarm resumes its pending member once and records a forbidden fallback", async () => {
	await using clean = new AsyncDisposableStack();
	const delayed: number[] = [];
	let target = "",
		round = 0,
		other = 0;
	const model = startResponses(
		(body) => {
			const role = String(body.instructions),
				input = JSON.stringify(body.input);
			if (role.includes("Execute the assigned mission")) {
				if (round++ === 0)
					return [
						{
							name: "spawn_agent",
							id: "limited",
							args: {
								target_host: target,
								message: "Capacity limited build",
								write_paths: ["lib"],
							},
						},
						{
							name: "spawn_agent",
							id: "steady",
							args: {
								target_host: target,
								message: "Independent verification",
								write_paths: ["checks"],
							},
						},
						{
							name: "spawn_agent",
							id: "strict",
							args: {
								target_host: target,
								message: "Unavailable strict family",
								write_paths: ["config"],
								model_family: "vision",
								allow_fallback: false,
							},
						},
					];
				if (round === 2)
					return [{ name: "await", id: "await", args: { mode: "all", timeout_s: 30 } }];
				return input.includes("failed") && input.includes("succeeded")
					? "Swarm reconciled capacity and model refusal."
					: "Incomplete swarm.";
			}
			if (role.includes("Coordinate missions")) return "NO_REPLY";
			if (input.includes("Capacity limited build")) {
				delayed.push(Date.now());
				if (delayed.length === 1)
					return Response.json(
						{
							error: {
								message: "Capacity recovers in one second.",
								type: "rate_limit_exceeded",
								code: "rate_limit_exceeded",
							},
						},
						{ status: 429, headers: { "retry-after": "1" } },
					);
				return "Built the approved component.";
			}
			if (input.includes("Independent verification")) other++;
			return "Verified.";
		},
		["gpt-5.2-codex", "gpt-5.2-pro"],
	);
	clean.defer(() => model.endpoint.stop(true));
	const p = await startMissionProject(clean, model.endpoint.url.origin, 2);
	const workerHost = p.hosts[1];
	if (!workerHost) throw new Error("Missing second host");
	target = workerHost.hostId;
	await model.dispatchFromRoom(clean, p.home, "Keep all member outcomes.");
	await until(async () => (delayed.length > 0 ? true : undefined));
	const r = await p.briefing("Swarm reconciled capacity and model refusal.");
	await viewMissionBriefing(clean, p.home, "Swarm reconciled capacity and model refusal.");
	expect(delayed).toHaveLength(2);
	const [firstDelay, secondDelay] = delayed;
	if (firstDelay === undefined || secondDelay === undefined) {
		throw new Error("Expected two delayed attempts");
	}
	expect(secondDelay - firstDelay).toBeGreaterThanOrEqual(900);
	expect(other).toBe(1);
	const rows = r.rows as {
		op: string;
		changes: { packet?: { member_outcomes: { outcome: string }[] } }[];
	}[];
	const settlements = rows
		.filter((row) => row.op === "mission_settle")
		.flatMap((row) => row.changes.flatMap((c) => (c.packet ? [c.packet] : [])));
	expect(settlements).toHaveLength(1);
	const [settlement] = settlements;
	if (!settlement) throw new Error("Expected settlement packet");
	expect(settlement.member_outcomes.find((m) => m.outcome === "failed")).toMatchObject({
		refusal: "model_not_found",
	});
	expect(settlement.member_outcomes.map((x) => x.outcome).sort()).toEqual([
		"failed",
		"succeeded",
		"succeeded",
	]);
}, 45000);

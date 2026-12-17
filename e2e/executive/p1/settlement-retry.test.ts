import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { until } from "../driver/host.ts";
import { projectId, startMissionProject } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

test("terminal intent survives revision drift and waits for the last open assignment", async () => {
	await using clean = new AsyncDisposableStack();
	const release = Promise.withResolvers<void>();
	let remote = "",
		round = 0;
	const { endpoint } = startResponses(async (body) => {
		const role = String(body.instructions);
		if (role.includes("Coordinate missions")) return "Filed.";
		if (role.includes("Execute the assigned mission")) {
			if (round++ === 0) return "Board packet ready.";
			if (round === 2)
				return [
					{
						name: "spawn_agent",
						id: "late-verification",
						args: { target_host: remote, message: "Verify the outstanding item." },
					},
				];
			return "Board packet ready.";
		}
		await release.promise;
		return "Outstanding item verified.";
	});
	clean.defer(() => endpoint.stop(true));
	const p = await startMissionProject(clean, endpoint.url.origin, 3);
	clean.defer(() => release.resolve());
	const [home, parent, child] = p.hosts;
	if (!home || !parent || !child) throw new Error("Expected three hosts");
	remote = child.hostId;
	const missionId = "01J9MANT000000000000000084",
		thread = `thr_${missionId}`;
	await home.pauseAt("before:mission_settle");
	await p.dispatch(missionId, thread, "Prepare the board packet.", parent.hostId);
	await home.paused("before:mission_settle");
	await parent.pauseAt("after:terminal-outbox");
	await parent.call("thread.submit", {
		thread,
		text: "Verify the outstanding item before publication.",
	});
	await until(async () => (round >= 3 ? true : undefined));
	await parent.paused("after:terminal-outbox");
	await parent.resume("after:terminal-outbox");
	await home.pauseAt("after:mission_settle");
	await home.resume("before:mission_settle");
	await home.paused("after:mission_settle");
	await home.resume("after:mission_settle");
	expect(JSON.stringify(await p.events())).not.toContain("Board packet ready.");
	await parent.crash();
	await parent.restart();
	release.resolve();
	const result = JSON.stringify(await p.briefing("Board packet ready.", 30_000));
	expect(result.match(/"outcome_summary"/g)).toHaveLength(1);
	expect(result).toContain('"outcome":"succeeded"');
	const db = new Database(join(home.home, "projects", `${projectId}.sqlite`), { readonly: true });
	try {
		expect(
			db
				.query("SELECT event_key FROM mission_outbox WHERE mission_id=? AND kind='settlement'")
				.all(missionId),
		).toEqual([{ event_key: JSON.stringify([missionId, 1, "settlement", "terminal"]) }]);
	} finally {
		db.close();
	}
}, 60000);

import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { until } from "../driver/host.ts";
import { projectId, startMissionProject } from "../driver/mission.ts";
import { receiptLink } from "../fixtures/receipt-link.ts";
import { startResponses } from "../fixtures/responses.ts";

for (const stage of ["before:materialize", "after:materialize"]) {
	test(`cancellation fences launch held ${stage}`, async () => {
		await using clean = new AsyncDisposableStack();
		let target = "",
			round = 0,
			workerCalls = 0;
		const { endpoint } = startResponses((body) => {
			if (String(body.instructions).includes("Execute the assigned mission")) {
				if (round++ === 0)
					return [
						{
							name: "spawn_agent",
							id: "reserve",
							args: { target_host: target, message: "Run only with a current reservation." },
						},
					];
				return [{ name: "await", id: "wait", args: { mode: "all", timeout_s: 90 } }];
			}
			if (!String(body.instructions).includes("Coordinate missions")) workerCalls++;
			return "Done.";
		});
		clean.defer(() => endpoint.stop(true));
		const p = await startMissionProject(clean, endpoint.url.origin, 2);
		const worker = p.hosts[1];
		if (!worker) throw new Error("Expected worker host");
		target = worker.hostId;
		await worker.pauseAt(stage);
		await worker.pauseAt("after:abort-fence");
		const missionId = "01J9MANT000000000000000079";
		await p.dispatch(missionId, `thr_${missionId}`, "Reserve the remote child.");
		await worker.paused(stage);
		const waiting = await until(async () => {
			const m = await p.mission(missionId);
			return m?.state === "waiting" ? m : undefined;
		});
		const cancel = await p.home.call("project.op", {
			projectId,
			op: "mission_cancel",
			args: { missionId, generation: 1, revision: waiting.revision },
		});
		expect(cancel.result).toMatchObject({ state: "cancelled" });
		await worker.paused("after:abort-fence");
		await worker.pauseAt("after:spawn-attempt");
		await worker.resume(stage);
		await worker.paused("after:spawn-attempt");
		await worker.resume("after:spawn-attempt");
		await worker.crash();
		await worker.restart();
		const db = new Database(join(worker.home, "host.sqlite"), { readonly: true });
		try {
			expect(
				db.query("SELECT generation FROM host_mission_fences WHERE mission_id=?").all(missionId),
			).toEqual([{ generation: 1 }]);
			expect(
				db.query("SELECT count(*) AS n FROM host_mission_assignments WHERE active=1").get(),
			).toEqual({ n: 0 });
			expect(
				db
					.query("SELECT count(*) AS n FROM threads WHERE lifecycle IN ('active','creating')")
					.get(),
			).toEqual({ n: 0 });
		} finally {
			db.close();
		}
		expect(workerCalls).toBe(0);
	}, 65000);
}

test("Home rejects an already signed actor command when the mission changes placement before commit", async () => {
	await using clean = new AsyncDisposableStack();
	const newPlacement = await receiptLink(clean, "mission_settle");
	const { endpoint } = startResponses(() => "Placement checked at commit.");
	clean.defer(() => endpoint.stop(true));
	const p = await startMissionProject(clean, endpoint.url.origin, 3, (s, t, path) =>
		s === 2 && t === 0 ? newPlacement.route(path) : path,
	);
	const [home, source, dest] = p.hosts;
	if (!home || !source || !dest) throw new Error("Expected three hosts");
	const mission = "01J9MANT000000000000000085",
		thread = `thr_${mission}`;
	await home.pauseAt("before:mission_settle");
	await p.dispatch(mission, thread, "Check the writer placement.", source.hostId);
	await home.paused("before:mission_settle");
	const migrationId = Bun.randomUUIDv7();
	await source.call("thread.move", {
		threadId: thread,
		migrationId,
		destinationHostId: dest.hostId,
	});
	await until(async () =>
		JSON.stringify(await source.call("move.status", { migrationId })).includes('"phase":"complete"')
			? true
			: undefined,
	);
	await newPlacement.arrived;
	await home.pauseAt("after:mission_settle");
	await home.resume("before:mission_settle");
	await home.paused("after:mission_settle");
	expect((await p.mission(mission))?.state).not.toBe("settled");
	expect(JSON.stringify(await p.events())).not.toContain("Placement checked at commit.");
	await home.resume("after:mission_settle");
	newPlacement.unblock();
	expect(
		JSON.stringify(await p.briefing("Placement checked at commit.")).match(/"outcome_summary"/g),
	).toHaveLength(1);
}, 60000);

test("A timed-out offline child receives its abort after steer and cancel", async () => {
	await using clean = new AsyncDisposableStack();
	const release = Promise.withResolvers<void>(),
		started = Promise.withResolvers<void>(),
		woken = Promise.withResolvers<void>();
	let worker = "",
		round = 0;
	const { endpoint } = startResponses(async (body) => {
		if (String(body.instructions).includes("Execute the assigned mission")) {
			if (++round === 1)
				return [
					{
						name: "spawn_agent",
						id: "remote",
						args: { target_host: worker, message: "Await remote evidence." },
					},
				];
			if (round === 2)
				return [{ name: "await", id: "timeout", args: { mode: "all", timeout_s: 3 } }];
			if (JSON.stringify(body.input).includes("timed_out")) woken.resolve();
		} else if (!String(body.instructions).includes("Coordinate missions")) started.resolve();
		await release.promise;
		return "NO_REPLY";
	});
	clean.defer(() => endpoint.stop(true));
	const link = await receiptLink(clean);
	const p = await startMissionProject(clean, endpoint.url.origin, 2, (s, t, path) =>
		s === 0 && t === 1 ? link.route(path) : path,
	);
	clean.defer(() => release.resolve());
	const remote = p.hosts[1];
	if (!remote) throw new Error("Expected remote host");
	worker = remote.hostId;
	const id = "01J9MANT000000000000000086";
	await p.dispatch(id, `thr_${id}`, "Track remote evidence.");
	await started.promise;
	link.setOffline(true);
	await woken.promise;
	const before = await p.mission(id);
	if (!before) throw new Error("Expected mission state before steer");
	const change = async (op: string, generation: number, revision: number) =>
		p.home.call("project.op", {
			projectId,
			op,
			args: {
				missionId: id,
				generation,
				revision,
				...(op === "mission_steer" ? { brief: "Reconsider the evidence." } : {}),
			},
		});
	expect((await change("mission_steer", 1, before.revision)).result).toMatchObject({
		generation: 2,
	});
	expect((await change("mission_cancel", 2, 1)).result).toMatchObject({
		state: "cancelled",
		generation: 3,
	});
	await remote.pauseAt("after:abort-fence");
	link.setOffline(false);
	await remote.paused("after:abort-fence");
	const db = new Database(join(remote.home, "host.sqlite"), { readonly: true });
	try {
		expect(
			db
				.query("SELECT active FROM host_mission_assignments WHERE mission_id=? AND generation=1")
				.all(id),
		).toEqual([{ active: 0 }]);
	} finally {
		db.close();
	}
}, 45000);

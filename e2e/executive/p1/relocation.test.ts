import { expect, test } from "bun:test";
import { viewMissionBriefing } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import {
	projectCli as cli,
	opsThreadId,
	projectId,
	startMissionProject,
} from "../driver/mission.ts";
import { receiptLink } from "../fixtures/receipt-link.ts";
import { startResponses } from "../fixtures/responses.ts";

async function moveHome(
	old: Awaited<ReturnType<typeof startMissionProject>>["home"],
	dest: { hostId: string },
	headSeq: number,
) {
	const moved = await old.call("project.move", {
		projectId,
		destination: dest.hostId,
		expectEpoch: 1,
	});
	expect(moved).toMatchObject({ homeEpoch: 2, to: dest.hostId });
	expect(Number(moved.sequence)).toBeGreaterThanOrEqual(headSeq);
	expect((await old.call("project.read", { projectId, view: "events" })).seq).toBe(moved.sequence);
}

test("J24 a parked parent moves while its child is offline and admits the retried receipt on the new host", async () => {
	await using clean = new AsyncDisposableStack();
	let remote = "",
		round = 0,
		started = false,
		lastMove = "";
	const release = Promise.withResolvers<void>();
	const { dispatchFromRoom, endpoint } = startResponses(async (body) => {
		if (String(body.instructions).includes("Execute the assigned mission")) {
			if (round++ === 0)
				return [
					{
						name: "spawn_agent",
						id: "remote",
						args: { target_host: remote, message: "Complete on the remote worker." },
					},
				];
			if (round === 2) return [{ name: "await", id: "wait", args: { mode: "all", timeout_s: 60 } }];
			return JSON.stringify(body.input).includes("succeeded")
				? "Relocated parent received the worker result."
				: "Missing worker evidence.";
		}
		if (JSON.stringify(body.input).includes("Complete on the remote worker.")) {
			started = true;
			await release.promise;
		}
		return "Done.";
	});
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 3);
	clean.defer(() => release.resolve());
	const [a, b, c] = project.hosts;
	if (!a || !b || !c) throw new Error("Expected three hosts");
	remote = c.hostId;
	const { thread } = await dispatchFromRoom(clean, project.home, "Wait for the remote worker.");
	await until(async () => {
		if (!started || round < 2) return;
		return JSON.stringify(
			await a.call("thread.entries", { thread, conversation: "active", bodies: "full" }),
		).includes("waiting")
			? true
			: undefined;
	});
	await a.pauseAt("after:thread-move-stage");
	const firstId = Bun.randomUUIDv7();
	await a.call("thread.move", {
		threadId: thread,
		destinationHostId: b.hostId,
		migrationId: firstId,
	});
	await a.paused("after:thread-move-stage");
	expect(await a.call("thread.move.cancel", { migrationId: `mig_${firstId}` })).toMatchObject({
		migrationId: `mig_${firstId}`,
		phase: "aborted",
	});
	expect((await a.call("thread.get", { threadId: thread })).thread).toMatchObject({
		placement_state: "here",
		placement_epoch: 2,
	});
	await a.resume("after:thread-move-stage");
	await c.crash();
	const migrationId = Bun.randomUUIDv7();
	const move = await a.call("thread.move", {
		threadId: thread,
		destinationHostId: b.hostId,
		migrationId,
	});
	expect(move.migrationId).toBe(migrationId);
	try {
		await until(async () => {
			lastMove = JSON.stringify(await a.call("move.status", { migrationId }));
			return lastMove.includes('"phase":"complete"') ? true : undefined;
		});
	} catch (e) {
		throw new Error(`Last observed move ${lastMove}`, { cause: e });
	}
	const atB = await b.call("thread.get", { threadId: thread });
	expect(atB.thread).toMatchObject({
		host_id: b.hostId,
		placement_epoch: 3,
		placement_state: "here",
	});
	await expect(
		a.call("thread.entries", { thread, conversation: "active", bodies: "full" }),
	).rejects.toThrow("unavailable");
	release.resolve();
	await c.restart();
	expect(
		JSON.stringify(await project.briefing("Relocated parent received the worker result.")).match(
			/"outcome_summary"/g,
		),
	).toHaveLength(1);
	await viewMissionBriefing(clean, project.home, "Relocated parent received the worker result.");
}, 55000);

test("Project Home moves with an offline child and an outstanding settlement", async () => {
	await using clean = new AsyncDisposableStack();
	let remote = "",
		round = 0;
	const { endpoint } = startResponses((body) => {
		if (String(body.instructions).includes("Execute the assigned mission")) {
			if (JSON.stringify(body.input).includes("Queue settlement before the move"))
				return "Pending publication received by the new Home.";
			if (round++ === 0)
				return [
					{
						name: "spawn_agent",
						id: "offline",
						args: { target_host: remote, message: "Verify after Home move." },
					},
				];
			if (round === 2) return [{ name: "await", id: "wait", args: { mode: "all", timeout_s: 90 } }];
			return "Moved Home received the verified result.";
		}
		return "Acknowledged.";
	});
	clean.defer(() => endpoint.stop(true));
	const withheld = await receiptLink(clean, "mission_settle");
	const p = await startMissionProject(clean, endpoint.url.origin, 3, (source, target, socket) =>
		source === 1 && target === 0 ? withheld.route(socket) : socket,
	);
	const [old, dest, child] = p.hosts;
	if (!old || !dest || !child) throw new Error("Expected three hosts");
	remote = child.hostId;
	await child.crash();
	const id = "01J9MANT000000000000000077";
	await p.dispatch(id, `thr_${id}`, "Await the offline verification.");
	await until(async () => ((await p.mission(id))?.state === "waiting" ? true : undefined));
	const pendingId = "01J9MANT000000000000000078";
	withheld.unblock();
	await old.pauseAt("before:mission_settle");
	await p.dispatch(pendingId, `thr_${pendingId}`, "Queue settlement before the move", dest.hostId);
	await old.paused("before:mission_settle");
	const head = await p.events();
	expect(JSON.stringify(head)).not.toContain("Pending publication received by the new Home.");
	await moveHome(old, dest, Number(head.seq));
	await old.resume("before:mission_settle");
	await until(async () =>
		withheld.replies.some(
			(r) =>
				r.code === "wrong_home" &&
				r.current?.homeHostId === dest.hostId &&
				r.current?.homeEpoch === 2,
		)
			? true
			: undefined,
	);
	await child.restart();
	const events = await until(async () => {
		const view = await dest.call("project.read", { projectId, view: "events" });
		const json = JSON.stringify(view);
		return json.includes("Moved Home received the verified result.") &&
			json.includes("Pending publication received by the new Home.")
			? json
			: undefined;
	}, 45000);
	expect(events.match(/"outcome_summary"/g)).toHaveLength(2);
	const state = await dest.call("project.read", { projectId, view: "missions" });
	expect(state.rows).toContainEqual(expect.objectContaining({ id, state: "settled" }));
}, 70000);

test("Ops coordination report stays pending across wrong_home and replays its original dispatch after adoption", async () => {
	await using clean = new AsyncDisposableStack();
	let calls = 0;
	const { endpoint } = startResponses((body) => {
		if (String(body.instructions).includes("Coordinate missions"))
			return calls++ === 0
				? [
						{
							name: "spawn_agent",
							id: "handoff",
							args: { message: "Publish the adopted dispatch." },
						},
					]
				: "Ops received the adopted briefing.";
		return "Dispatch recovered after adoption.";
	});
	clean.defer(() => endpoint.stop(true));
	const p = await startMissionProject(clean, endpoint.url.origin, 2);
	const [old, dest] = p.hosts;
	if (!old || !dest) throw new Error("Expected two hosts.");
	await old.pauseAt("before:mission_dispatch");
	await old.pauseAt("retry:coordination-home");
	await old.call("thread.submit", { thread: opsThreadId, text: "Delegate the adoption check." });
	const request = await old.paused("before:mission_dispatch");
	await moveHome(old, dest, Number((await p.events()).seq));
	await old.resume("before:mission_dispatch");
	expect(await old.paused("retry:coordination-home")).toBe(request);
	await old.crash();
	await old.restart();
	await until(async () =>
		JSON.stringify(await dest.call("project.read", { projectId, view: "events" })).includes(
			"Dispatch recovered after adoption.",
		)
			? true
			: undefined,
	);
	expect((await dest.call("project.read", { projectId, view: "missions" })).rows).toHaveLength(1);
	await until(async () =>
		JSON.stringify(
			await old.call("thread.entries", {
				thread: opsThreadId,
				conversation: "active",
				bodies: "full",
			}),
		).includes("Ops received the adopted briefing.")
			? true
			: undefined,
	);
}, 55000);

for (const scope of [projectId, `acct_${"a".repeat(26)}`])
	test(`Owner CLI resumes ${scope.slice(0, 4)} Home move and restore after SIGKILL`, async () => {
		await using clean = new AsyncDisposableStack();
		const provider = startResponses();
		clean.defer(() => provider.endpoint.stop(true));
		const p = await startMissionProject(clean, provider.endpoint.url.origin, 2, undefined, scope);
		const dest = p.hosts[1];
		if (!dest) throw new Error("Expected destination host");

		const interrupted = async (
			host: typeof p.home,
			stage: string,
			command: Promise<unknown>,
			code: "daemon_unavailable" | "unavailable",
		) => {
			const [witness, failure] = await Promise.all([
				host.cut(stage),
				command.then(
					() => null,
					(error: unknown) => error,
				),
			]);
			expect(witness.daemon).toBe(true);
			if (!(failure instanceof Error)) throw new Error(`Expected a CLI failure at ${stage}`);
			expect(JSON.parse(failure.message)).toMatchObject({ error: { code } });
			return witness;
		};

		await p.home.armCut("after:home-release");
		await interrupted(
			p.home,
			"after:home-release",
			cli(p.home, "move", scope, dest.hostId, "1"),
			"daemon_unavailable",
		);
		await dest.armCut("after:home-activation-epoch");
		await p.home.restart();
		await interrupted(
			dest,
			"after:home-activation-epoch",
			cli(p.home, "move", scope, dest.hostId, "1"),
			"unavailable",
		);
		await dest.restart();
		expect(await cli(p.home, "move", scope, dest.hostId, "1")).toMatchObject({
			homeEpoch: 2,
			to: dest.hostId,
		});
		const backup = await cli(dest, "backup", scope);
		expect(backup.digest).toMatch(/^[a-f0-9]{64}$/u);
		await dest.call("project.op", {
			projectId: scope,
			op: "room_configure",
			args: { typingMs: 61234, questionMs: 830000, idleMs: 2500000 },
		});
		await dest.armCut("after:home-restore-stage");
		const witness = await interrupted(
			dest,
			"after:home-restore-stage",
			cli(dest, "restore", scope, backup.backupId),
			"daemon_unavailable",
		);
		await dest.restart();
		const state = await dest.call("project.op", { projectId: scope, op: "room_state", args: {} });
		expect(state.result).toMatchObject({ settings: { typingMs: 75000 } });
		const operation = scope === projectId ? "project.restore" : "account.restore";
		const retry = () =>
			dest.call(operation, { projectId: scope, backupId: backup.backupId }, witness.requestId);
		const replay = await retry();
		await dest.call("project.op", {
			projectId: scope,
			op: "room_configure",
			args: { typingMs: 61235, questionMs: 830000, idleMs: 2500000 },
		});
		expect(await retry()).toEqual(replay);
		expect(
			(await dest.call("project.op", { projectId: scope, op: "room_state", args: {} })).result,
		).toMatchObject({ settings: { typingMs: 61235 } });
	}, 65000);

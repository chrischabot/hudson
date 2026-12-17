import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { until } from "../driver/host.ts";
import { profileId, projectId, startMissionProject } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

test("standing specialist retains its seat across missions and its burst leaf cannot delegate", async () => {
	await using clean = new AsyncDisposableStack();
	const seat = {
		id: "st_01J9MANT000000000000000081",
		threadId: "thr_01J9MANT000000000000000081",
		hostId: "",
		generation: 1,
		epoch: 1,
	};
	let missionRound = 0,
		seatRound = 0,
		leafRound = 0,
		denials = 0,
		assignment = 0,
		restrictedCalls = 0;
	const { endpoint } = startResponses((body) => {
		const role = String(body.instructions),
			input = JSON.stringify(body.input);
		if (role.includes("Coordinate missions")) return "Filed.";
		if (role.includes("Execute the assigned mission")) {
			if (missionRound++ === 0)
				return [
					{
						name: "spawn_agent",
						id: `staff${assignment}`,
						args: {
							standing_seat: seat,
							remaining_depth: 1,
							write_paths: ["seat.txt"],
							message: `Perform standing assignment ${assignment}`,
						},
					},
				];
			if (missionRound === 2)
				return [{ name: "await", id: "wait", args: { mode: "all", timeout_s: 30 } }];
			if (assignment === 1 && missionRound === 3)
				return [
					{
						name: "spawn_agent",
						id: "reuse",
						args: {
							standing_seat: seat,
							remaining_depth: 0,
							message: "Inspect the first result in the same standing seat.",
						},
					},
				];
			if (assignment === 1 && missionRound === 4)
				return [{ name: "await", id: "wait-again", args: { mode: "all", timeout_s: 30 } }];
			return `Specialist reported assignment ${assignment}`;
		}
		if (role.includes("specialist on this project")) {
			if (
				assignment === 1 &&
				input.includes("Inspect the first result in the same standing seat.")
			) {
				if (restrictedCalls++ === 0)
					return [
						{
							name: "spawn_agent",
							id: "forbidden-leaf",
							args: { message: "Try to renew the spent allowance." },
						},
					];
				expect((body.tools as { name: string }[]).map((t) => t.name)).not.toContain("spawn_agent");
				const denied = (body.input as { call_id?: string; output?: string }[]).find(
					(i) => i.call_id === "forbidden-leaf" && i.output,
				);
				expect(denied?.output).toMatch(
					/not registered|unknown tool|not mounted|not available|not found|unknown_tool/i,
				);
				return "Inspected without another delegation edge.";
			}
			if (seatRound++ === 0)
				return [
					{
						name: "spawn_agent",
						id: `leaf${assignment}`,
						args: { message: `Verify the burst assignment ${assignment}` },
					},
				];
			if (seatRound === 2)
				return [
					{ name: "await", id: `wait-leaf${assignment}`, args: { mode: "all", timeout_s: 30 } },
				];
			if (assignment === 2 && seatRound === 3)
				return [
					{
						name: "apply_patch",
						id: "write-after-move",
						args: {
							input:
								"*** Begin Patch\n*** Add File: seat.txt\n+Moved specialist verified.\n*** End Patch",
						},
					},
				];
			return "Verification complete.";
		}
		if (role.includes("bounded errand")) {
			if (leafRound++ === 0)
				return [
					{
						name: "spawn_agent",
						id: "grandchild",
						args: { message: "Attempt to exceed the depth limit." },
					},
				];
			expect((body.tools as { name: string }[]).map((tool) => tool.name)).not.toContain(
				"spawn_agent",
			);
			const refusal = (body.input as { type?: string; call_id?: string; output?: string }[]).find(
				(item) => item.type === "function_call_output" && item.call_id === "grandchild",
			);
			expect(refusal?.output).toMatch(
				/not registered|unknown tool|not mounted|not available|not found|unknown_tool/i,
			);
			denials++;
			return "Leaf verified.";
		}
		throw new Error("Unexpected assignment role");
	});
	clean.defer(() => endpoint.stop(true));
	const p = await startMissionProject(clean, endpoint.url.origin, 3);
	const initialTarget = p.hosts[1];
	if (!initialTarget) throw new Error("Expected standing target host");
	let target = initialTarget;
	const firstTarget = initialTarget;
	seat.hostId = target.hostId;
	await target.call("thread.create", {
		threadId: seat.threadId,
		role: "staff",
		staffId: seat.id,
		projectId,
		inferenceProfileId: profileId,
	});
	for (const [op, args] of [
		["staff_propose", { seatId: seat.id, roleId: "accountant", hostId: seat.hostId }],
		["staff_transition", { seatId: seat.id, toState: "onboarding", expectedVersion: 1 }],
		[
			"staff_transition",
			{
				seatId: seat.id,
				toState: "active",
				expectedVersion: 2,
				threadId: seat.threadId,
				hostId: seat.hostId,
			},
		],
	] as const) {
		const r = await p.home.call("project.op", { projectId, op, args });
		expect(r.status, JSON.stringify(r)).toBe("applied");
	}
	for (assignment = 1; assignment <= 2; assignment++) {
		if (assignment === 1) await target.pauseAt("before:standing-launch");
		missionRound = seatRound = leafRound = 0;
		const id = `01J9MANT00000000000000008${1 + assignment}`;
		await p.dispatch(id, `thr_${id}`, `Commission the standing specialist ${assignment}`);
		if (assignment === 1) {
			await target.paused("before:standing-launch");
			const migrationId = Bun.randomUUIDv7();
			const dest = p.hosts[2];
			if (!dest) throw new Error("Expected destination host");
			await target.call("thread.move", {
				threadId: seat.threadId,
				destinationHostId: dest.hostId,
				migrationId,
			});
			await until(async () =>
				JSON.stringify(await target.call("move.status", { migrationId })).includes(
					'"phase":"complete"',
				)
					? true
					: undefined,
			);
			await target.resume("before:standing-launch");
			target = dest;
			seat.epoch++;
			seat.hostId = dest.hostId;
			expect((await target.call("thread.get", { threadId: seat.threadId })).thread).toMatchObject({
				staff_id: seat.id,
				placement_epoch: 2,
			});
		}
		await p.briefing(`Specialist reported assignment ${assignment}`);
		expect(denials).toBe(assignment);
		expect((await p.mission(id))?.state).toBe("settled");
	}
	const entries = JSON.stringify(
		await target.call("thread.entries", {
			thread: seat.threadId,
			conversation: "active",
			bodies: "full",
			limit: 200,
		}),
	);
	for (const n of [1, 2]) expect(entries).toContain(`Perform standing assignment ${n}`);
	expect(restrictedCalls).toBe(2);
	type Listed = { container: { member?: string } }[];
	const list = (await target.call("thread.list")).threads as Listed;
	expect(list.filter((t) => t.container.member === "staff")).toHaveLength(1);
	expect(list.filter((t) => t.container.member === "leaf")).toHaveLength(2);
	const firstList = (await firstTarget.call("thread.list")).threads as Listed;
	expect(firstList.filter((t) => t.container.member === "leaf")).toHaveLength(0);
	expect(
		await readFile(
			join(target.home, "threads", seat.threadId, "e2", "workspace", "seat.txt"),
			"utf8",
		),
	).toContain("Moved specialist verified.");
}, 90000);

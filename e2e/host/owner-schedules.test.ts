import { expect, test } from "bun:test";
import { startHost } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

type ScheduleRows = {
	rows: { id: string; name: string; state: string; schedule: unknown; nextAt?: number }[];
	next?: string;
};

test("an owner pauses, resumes and removes a project schedule, and each project lists only its own", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses(() => "Unused.");
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());
	const create = async (name: string) =>
		((await host.call("project.create", { name })) as { projectId: string }).projectId;
	const project = await create("Weekly digest");
	const other = await create("Quiet project");
	const list = async (id = project) =>
		(await host.call("events.schedules.list", {
			target: { kind: "project", id },
		})) as ScheduleRows;
	const control = (scheduleId: string, action: "pause" | "resume" | "remove", id = project) =>
		host.call("events.schedules.control", {
			target: { kind: "project", id },
			scheduleId,
			control: action,
		}) as Promise<{ receipt: { status: string; result: { state: string } } }>;

	const { scheduleId } = (await host.call("schedule.create", {
		ownerKind: "project",
		ownerId: project,
		jobName: "digest",
		spec: { every: 60 },
	})) as { scheduleId: string };

	const listed = await list();
	expect(listed.rows).toHaveLength(1);
	expect(listed.rows[0]).toMatchObject({
		id: scheduleId,
		name: "digest",
		state: "active",
		schedule: { every: 60 },
	});
	expect(listed.rows[0]?.nextAt).toBeGreaterThan(Date.now());
	expect((await list(other)).rows).toEqual([]);

	await expect(control(scheduleId, "pause", other)).rejects.toThrow(/not found/u);
	expect(await control(scheduleId, "pause")).toMatchObject({
		receipt: { status: "applied", result: { state: "paused" } },
	});
	const paused = await list();
	expect(paused.rows).toHaveLength(1);
	expect(paused.rows[0]).toMatchObject({ id: scheduleId, state: "paused" });
	expect(paused.rows[0]?.nextAt).toBeUndefined();

	expect(await control(scheduleId, "resume")).toMatchObject({
		receipt: { status: "applied", result: { state: "active" } },
	});
	const resumed = await list();
	expect(resumed.rows[0]).toMatchObject({
		id: scheduleId,
		state: "active",
		schedule: { every: 60 },
	});
	expect(resumed.rows[0]?.nextAt).toBeGreaterThan(Date.now());

	await host.halt();
	await host.restart();
	expect((await list()).rows[0]).toMatchObject({ id: scheduleId, state: "active" });

	expect(await control(scheduleId, "remove")).toMatchObject({
		receipt: { status: "applied", result: { state: "removed" } },
	});
	expect((await list()).rows).toEqual([]);
	await expect(control(scheduleId, "resume")).rejects.toThrow(/not found/u);
}, 60000);

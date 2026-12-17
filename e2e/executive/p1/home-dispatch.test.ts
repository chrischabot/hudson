import { expect, test } from "bun:test";
import { startHost } from "../driver/host.ts";

test("backstage owner dispatches two missions, steers one and fences its old generation", async () => {
	const host = await startHost("http://127.0.0.1:1");
	try {
		const projectId = "proj_01J9MANT000000000000000001";
		const projectOp = (op: string, args: Record<string, unknown>, requestId?: string) =>
			host.call("project.op", { projectId, op, args }, requestId);
		const init = await projectOp("project_init", {
			projectId,
			name: "Parallel projects",
			goal: "Coordinate independent missions",
		});
		expect(init.status).toBe("applied");
		const opsThreadId = "thr_01J9MANT000000000000000001";
		const missionA = "01J9MANT000000000000000011";
		const missionB = "01J9MANT000000000000000012";
		const contract = {
			missionId: missionA,
			opsThreadId,
			missionThreadId: "thr_01J9MANT000000000000000002",
			causeKey: "owner-A",
			brief: "Check the first run",
			audience: ["owner"],
			targetHostId: host.hostId,
		};
		const id = Bun.randomUUIDv7();
		const a = await projectOp("mission_dispatch", contract, id);
		expect(a.result).toMatchObject({ generation: 1, disposition: "accepted" });
		expect(await projectOp("mission_dispatch", contract, id)).toEqual(a);
		const b = await projectOp("mission_dispatch", {
			...contract,
			missionId: missionB,
			causeKey: "owner-B",
			missionThreadId: "thr_01J9MANT000000000000000003",
		});
		expect(b.result).toMatchObject({ generation: 1, disposition: "accepted" });
		expect(
			(
				await projectOp("mission_steer", {
					missionId: missionA,
					generation: 1,
					revision: 1,
					brief: "Use the revised brief",
				})
			).result,
		).toMatchObject({ generation: 2 });
		expect(
			(await projectOp("mission_cancel", { missionId: missionA, generation: 1, revision: 1 }))
				.result,
		).toMatchObject({ disposition: "obsolete" });
		expect(
			(await projectOp("mission_cancel", { missionId: missionA, generation: 2, revision: 1 }))
				.result,
		).toMatchObject({ state: "cancelled", generation: 3 });
		expect(
			(
				await projectOp("mission_steer", {
					missionId: missionB,
					generation: 1,
					revision: 1,
					brief: "Continue independently",
				})
			).result,
		).toMatchObject({ generation: 2 });
	} finally {
		await host.stop();
	}
}, 30000);

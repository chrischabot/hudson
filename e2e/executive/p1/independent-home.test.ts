import { expect, test } from "bun:test";
import { profileId, startMissionProject } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

test("an unavailable configured Home leaves an independent project free to settle", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses(() => "Independent project settled.");
	clean.defer(() => endpoint.stop(true));
	const p = await startMissionProject(clean, endpoint.url.origin, 1);
	const missing = "proj_01J9MANT000000000000000001";
	await p.home.call("mission.network.configure", {
		projectId: missing,
		profileId,
		homeHostId: p.home.hostId,
		peers: [],
	});
	const id = "01J9MANT000000000000000099";
	await p.dispatch(id, `thr_${id}`, "Publish the independent result.");
	expect(
		JSON.stringify(await p.briefing("Independent project settled.")).match(/"outcome_summary"/g),
	).toHaveLength(1);
	expect((await p.mission(id))?.state).toBe("settled");
}, 30000);

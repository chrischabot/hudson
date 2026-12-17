import { expect, test } from "bun:test";
import { startMissionProject } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

test("Account Home authenticates a remote mission, replays dispatch and delivers one owner briefing", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses((body) =>
		String(body.instructions).includes("Execute the assigned mission")
			? "Account assignment completed."
			: "Account Ops received the result.",
	);
	clean.defer(() => endpoint.stop(true));
	const account = `acct_${"a".repeat(26)}`;
	const p = await startMissionProject(clean, endpoint.url.origin, 2, undefined, account);
	const remote = p.hosts[1];
	if (!remote) throw new Error("Expected remote host");
	const id = "01J9MANT000000000000000071";
	await p.dispatch(id, `thr_${id}`, "Prepare the account briefing.", remote.hostId);
	await p.dispatch(id, `thr_${id}`, "Prepare the account briefing.", remote.hostId);
	await p.briefing("Account assignment completed.");
	await p.home.crash();
	await p.home.restart();
	const events = JSON.stringify(await p.events());
	expect(events.match(/"outcome_summary"/g)).toHaveLength(1);
	expect((await p.mission(id))?.state).toBe("settled");
	await expect(
		p.home.call("project.read", { projectId: `acct_${"b".repeat(26)}`, view: "events" }),
	).rejects.toThrow();
}, 40000);

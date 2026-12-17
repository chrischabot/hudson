import { expect, test } from "bun:test";
import { join } from "node:path";
import { startHost, until } from "../driver/host.ts";
import { startResponses } from "../fixtures/responses.ts";

test("the project Home launches a remote Mission with its target host model pin", async () => {
	await using clean = new AsyncDisposableStack();
	const release = Promise.withResolvers<void>();
	const { endpoint, requests } = startResponses(async (body) => {
		if (String(body.instructions).includes("Execute the assigned mission")) await release.promise;
		return "Verified supervised answer.";
	});
	clean.defer(() => endpoint.stop(true));
	const a = await startHost(endpoint.url.origin);
	clean.defer(a.stop);
	const b = await startHost(endpoint.url.origin);
	clean.defer(b.stop);
	const projectId = "proj_01J9MANT000000000000000011",
		profileId = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
	for (const [host, peer] of [
		[a, b],
		[b, a],
	] as const) {
		const info = await peer.call("host.identity");
		await host.call("mission.network.configure", {
			projectId,
			profileId,
			homeHostId: a.hostId,
			peers: [
				{
					hostId: peer.hostId,
					publicKey: info.signingPublicJwk,
					socketPath: join(peer.home, "mission.sock"),
				},
			],
		});
	}
	await a.call("project.op", {
		projectId,
		op: "project_init",
		args: { name: "Remote mission", goal: "Produce a remote answer" },
	});
	const opsThreadId = "thr_01J9MANT000000000000000001",
		missionThreadId = "thr_01J9MANT000000000000000002";
	await a.call("thread.create", {
		threadId: opsThreadId,
		role: "ops",
		projectId,
		inferenceProfileId: profileId,
	});
	const args = {
		missionId: "01J9MANT000000000000000013",
		opsThreadId,
		missionThreadId,
		causeKey: "remote-mission",
		brief: "Execute the remote assignment",
		audience: ["owner"],
		targetHostId: b.hostId,
		model_family: "codex",
		allow_fallback: true,
	};
	expect(
		(await a.call("project.op", { projectId, op: "mission_dispatch", args })).result,
	).toMatchObject({ disposition: "accepted" });
	await until(async () =>
		requests.some((raw) => raw.includes("Execute the remote assignment")) ? true : undefined,
	);
	const result = await b.call("thread.get", { threadId: missionThreadId });
	expect(result.thread).toMatchObject({
		host_id: b.hostId,
		role: "mission",
		placement_state: "here",
	});
	expect((result.thread as { model_id: string }).model_id).toContain("codex");
	await a.crash();
	release.resolve();
	await until(async () => {
		const entries = await b.call("thread.entries", {
			thread: missionThreadId,
			conversation: "active",
			bodies: "full",
		});
		return JSON.stringify(entries).includes("Verified supervised answer.") ? true : undefined;
	});
	await a.restart();
	const projection = await until(async () => {
		const result = await a.call("project.read", { projectId, view: "events" });
		return JSON.stringify(result).includes("Verified supervised answer.") ? result : undefined;
	});
	expect(JSON.stringify(projection).match(/"outcome_summary"/g)).toHaveLength(1);
}, 30000);

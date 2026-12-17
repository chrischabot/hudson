import { expect, test } from "bun:test";
import { join } from "node:path";
import { startHost, until } from "../driver/host.ts";
import { startResponses } from "../fixtures/responses.ts";

test("Ops releases the initiating turn and Mission awaits a remote worker before briefing Ops", async () => {
	await using clean = new AsyncDisposableStack();
	let homeHost = "",
		remoteHost = "";
	const requests: { seat: string; round: number }[] = [];
	const inference = startResponses(async (body) => {
		const text = JSON.stringify(body.input);
		const purpose = String(body.instructions);
		const seat = purpose.includes("Coordinate missions")
			? "ops"
			: purpose.includes("Execute the assigned mission")
				? "mission"
				: "worker";
		const round = requests.filter((r) => r.seat === seat).length;
		requests.push({ seat, round });
		if (seat === "ops" && round === 0)
			return [
				{
					name: "spawn_agent",
					args: { message: "Review the assigned work.", target_host: homeHost },
					id: "open-mission",
				},
			];
		if (seat === "mission" && round === 0)
			return [
				{
					name: "spawn_agent",
					args: {
						message: "Verify the worker assignment.",
						target_host: remoteHost,
						write_paths: ["source"],
					},
					id: "open-worker",
				},
			];
		if (seat === "mission" && round === 1)
			return [{ name: "await", args: { mode: "all", timeout_s: 15 }, id: "await-worker" }];
		if (seat === "worker") {
			await Bun.sleep(200);
			return "Worker verified the assigned work.";
		}
		if (seat === "mission")
			return text.includes("succeeded")
				? "Remote worker succeeded."
				: "Mission resumed without terminal evidence.";
		return "Ops received the briefing.";
	});
	clean.defer(() => inference.endpoint.stop(true));
	const home = await startHost(inference.endpoint.url.origin);
	clean.defer(home.stop);
	const worker = await startHost(inference.endpoint.url.origin);
	clean.defer(worker.stop);
	homeHost = home.hostId;
	remoteHost = worker.hostId;
	const projectId = "proj_01J9MANT000000000000000020",
		opsThreadId = "thr_01J9MANT000000000000000020",
		profileId = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
	for (const [host, peer] of [
		[home, worker],
		[worker, home],
	] as const) {
		const info = await peer.call("host.identity");
		await host.call("mission.network.configure", {
			projectId,
			profileId,
			homeHostId: home.hostId,
			ops: { threadId: opsThreadId, hostId: home.hostId, epoch: 1 },
			peers: [
				{
					hostId: peer.hostId,
					publicKey: info.signingPublicJwk,
					socketPath: join(peer.home, "mission.sock"),
				},
			],
		});
	}
	await home.call("project.op", {
		projectId,
		op: "project_init",
		args: { name: "Backstage Ops", goal: "Receive the verified outcome" },
	});
	await home.call("thread.create", {
		threadId: opsThreadId,
		role: "ops",
		projectId,
		inferenceProfileId: profileId,
	});
	await home.call("thread.submit", { thread: opsThreadId, text: "Delegate a review" });
	try {
		const summary = await until(async () => {
			const r = await home.call("project.read", { projectId, view: "events" });
			return JSON.stringify(r).includes("Remote worker succeeded.") ? r : undefined;
		});
		expect(JSON.stringify(summary).match(/"outcome_summary"/g)).toHaveLength(1);
		expect(requests.filter((r) => r.seat === "worker")).toHaveLength(1);
		const entries = await home.call("thread.entries", {
			thread: opsThreadId,
			conversation: "active",
			bodies: "full",
		});
		expect(JSON.stringify(entries)).toContain("releaseOps");
	} catch (err) {
		throw new Error(`Observed provider rounds ${JSON.stringify(requests)}`, { cause: err });
	}
}, 30000);

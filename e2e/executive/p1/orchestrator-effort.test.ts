import { expect, test } from "bun:test";
import { join } from "node:path";
import { startHost, until } from "../driver/host.ts";
import { startResponses } from "../fixtures/responses.ts";

test("Orchestrator-set reasoning_effort per spawned agent reaches each child's provider wire payload intact", async () => {
	await using clean = new AsyncDisposableStack();
	let homeHost = "",
		workerHost = "";
	const capturedChildren = new Map<
		string,
		{ readonly effort: string | undefined; readonly maxOutputTokens: number | undefined }
	>();
	let opsRound = 0;
	let missionRound = 0;

	const inference = startResponses(async (body) => {
		const text = JSON.stringify(body.input);
		const purpose = String(body.instructions);
		const seat = purpose.includes("Coordinate missions")
			? "ops"
			: purpose.includes("Execute the assigned mission")
				? "mission"
				: "worker";

		if (seat === "ops" && opsRound === 0) {
			opsRound++;
			return [
				{
					name: "spawn_agent",
					args: {
						message: "Run three effort-differentiated tasks.",
						target_host: homeHost,
					},
					id: "open-mission",
				},
			];
		}

		if (seat === "mission" && missionRound === 0) {
			missionRound++;
			return [
				{
					name: "spawn_agent",
					args: {
						message: "TASK_WRITING: Draft a short release note.",
						target_host: workerHost,
						write_paths: ["docs/note.md"],
						reasoning_effort: "medium",
					},
					id: "spawn-medium",
				},
				{
					name: "spawn_agent",
					args: {
						message: "TASK_CODING: Solve a complex concurrency race.",
						target_host: workerHost,
						write_paths: ["src/race.ts"],
						reasoning_effort: "xhigh",
					},
					id: "spawn-xhigh",
				},
				{
					name: "spawn_agent",
					args: {
						message: "TASK_DEFAULT: Standard investigation task.",
						target_host: workerHost,
						write_paths: ["src/default.ts"],
					},
					id: "spawn-default",
				},
			];
		}

		if (seat === "mission" && missionRound === 1) {
			missionRound++;
			return [{ name: "await", args: { mode: "all", timeout_s: 20 }, id: "await-all" }];
		}

		if (seat === "worker") {
			const reasoning = body.reasoning as { readonly effort?: string } | undefined;
			const maxOutputTokens =
				typeof body.max_output_tokens === "number" ? body.max_output_tokens : undefined;
			const key = text.includes("TASK_WRITING")
				? "writing"
				: text.includes("TASK_CODING")
					? "coding"
					: "default";
			capturedChildren.set(key, { effort: reasoning?.effort, maxOutputTokens });
			return `Completed ${key}.`;
		}

		if (seat === "mission") {
			return "All three effort-calibrated workers succeeded.";
		}
		return "Ops settled the mission.";
	});

	clean.defer(() => inference.endpoint.stop(true));
	const home = await startHost(inference.endpoint.url.origin);
	clean.defer(home.stop);
	const worker = await startHost(inference.endpoint.url.origin);
	clean.defer(worker.stop);
	homeHost = home.hostId;
	workerHost = worker.hostId;

	const projectId = "proj_01J9MANT000000000000000091",
		opsThreadId = "thr_01J9MANT000000000000000091",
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
		args: { name: "Effort Routing", goal: "Honor orchestrator-set effort per spawned worker" },
	});
	await home.call("thread.create", {
		threadId: opsThreadId,
		role: "ops",
		projectId,
		inferenceProfileId: profileId,
	});
	await home.call("thread.submit", { thread: opsThreadId, text: "Dispatch calibrated workers" });

	await until(async () => {
		const r = await home.call("project.read", { projectId, view: "events" });
		return JSON.stringify(r).includes("All three effort-calibrated workers succeeded.")
			? r
			: undefined;
	});

	expect(capturedChildren.get("writing")).toEqual({ effort: "medium", maxOutputTokens: 32_768 });
	expect(capturedChildren.get("coding")).toEqual({ effort: "xhigh", maxOutputTokens: 32_768 });
	expect(capturedChildren.get("default")).toEqual({ effort: "high", maxOutputTokens: 32_768 });
}, 30_000);

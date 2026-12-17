import { expect, test } from "bun:test";
import { settledMembers, startMissionProject } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

test("Mission and independent reviewer read the same remote file after a slow parent seals its wait", async () => {
	await using clean = new AsyncDisposableStack();
	const value = crypto.randomUUID();
	const opened = Promise.withResolvers<void>(),
		seal = Promise.withResolvers<void>(),
		finish = Promise.withResolvers<void>();
	clean.defer(() => {
		seal.resolve();
		finish.resolve();
	});
	let remote = "",
		mission = 0,
		producer = 0,
		reviewer = 0,
		ref = "";
	const { endpoint } = startResponses(async (body) => {
		const input = body.input as { call_id?: string; output?: string; content?: unknown }[];
		const text = JSON.stringify(input),
			role = String(body.instructions);
		const out = (id: string) => input.find((i) => i.call_id === id && i.output)?.output;
		if (role.includes("Execute the assigned mission")) {
			switch (++mission) {
				case 1:
					return [
						{
							name: "spawn_agent",
							id: "author",
							args: {
								message: "Write the measurement.",
								target_host: remote,
								write_paths: ["reading.txt"],
							},
						},
					];
				case 2:
					opened.resolve();
					await seal.promise;
					return [{ name: "await", id: "collect-author", args: { mode: "all" } }];
				case 3: {
					const receipt = settledMembers(input).find((r) => r.outcome === "succeeded");
					expect(receipt).toMatchObject({
						summary: "Measurement captured.",
						audience: ["owner"],
						outcome: "succeeded",
					});
					const artifact = receipt?.artifact_refs[0];
					if (!artifact) throw new Error("The completed assignment did not publish its file.");
					ref = artifact.digest;
					return [{ name: "mission_artifact_read", id: "inspect", args: { digest: ref } }];
				}
				case 4:
					return [
						{
							name: "spawn_agent",
							id: "critic",
							args: { message: `Independently read ${ref}`, agent_type: "reviewer" },
						},
					];
				case 5:
					return [{ name: "await", id: "collect-review", args: { mode: "all" } }];
				case 6: {
					const inspectOut = out("inspect");
					if (!inspectOut) throw new Error("Missing inspect output");
					const measured = Buffer.from(JSON.parse(inspectOut).bytes, "base64").toString().trim();
					expect(text).toContain(`Independently verified ${measured}`);
					return [
						{
							name: "mission_settle",
							id: "settle",
							args: {
								outcome: "partial",
								outcome_summary: `Measured ${measured}`,
								metrics_delta: [measured],
								goal_progress: ["Reviewed measurement"],
								risks_and_stalls: ["Repeat measurement pending"],
								artifact_refs: [ref],
								decisions_needed: [],
								strategic_fact_candidates: [],
							},
						},
					];
				}
				default:
					return "NO_REPLY";
			}
		}
		if (text.includes("Write the measurement.") && !role.includes("Coordinate missions")) {
			if (++producer === 1)
				return [
					{
						name: "apply_patch",
						id: "write",
						args: {
							input: `*** Begin Patch\n*** Add File: reading.txt\n+${value}\n*** End Patch`,
						},
					},
				];
			if (producer === 2) {
				const targetHost = p.hosts[1];
				if (!targetHost) throw new Error("Expected remote host");
				await targetHost.armCut("after:tool-receipt");
				return [{ name: "mission_artifact_publish", id: "publish", args: { path: "reading.txt" } }];
			}
			expect(out("publish")).toContain("digest");
			await finish.promise;
			return "Measurement captured.";
		}
		if (text.includes("Independently read ") && !role.includes("Coordinate missions")) {
			if (++reviewer === 1) {
				const match = text.match(/Independently read ([a-f0-9]{64})/u);
				const digest = match?.[1];
				if (!digest) throw new Error("Missing artifact digest in review prompt");
				return [
					{
						name: "mission_artifact_read",
						id: "review",
						args: { digest },
					},
				];
			}
			const reviewOut = out("review");
			if (!reviewOut) throw new Error("Missing review output");
			return `Independently verified ${Buffer.from(JSON.parse(reviewOut).bytes, "base64").toString().trim()}`;
		}
		return "NO_REPLY";
	});
	clean.defer(() => endpoint.stop(true));
	const p = await startMissionProject(clean, endpoint.url.origin, 2);
	const remoteHost = p.hosts[1];
	if (!remoteHost) throw new Error("Expected remote host");
	remote = remoteHost.hostId;
	const id = "01J9MANT000000000000000084";
	await p.dispatch(id, `thr_${id}`, "Verify the measurement.");
	await opened.promise;
	expect((await remoteHost.cut("after:tool-receipt")).requestId).toBe("publish");
	const { until } = await import("../driver/host.ts");
	await until(async () => (producer >= 3 ? true : undefined));
	await Promise.all(p.hosts.map((h) => h.advance(6 * 60000)));
	seal.resolve();
	await until(async () => ((await p.mission(id))?.state === "waiting" ? true : undefined));
	await Promise.all(p.hosts.map((h) => h.advance(6 * 60000)));
	expect((await p.mission(id))?.state).toBe("waiting");
	finish.resolve();
	const result = JSON.stringify(await p.briefing(`Measured ${value}`));
	expect(result).toContain('"outcome":"partial"');
	expect(result).toContain(`"artifact_refs":["${ref}"]`);
	expect(result).toContain(`"metrics_delta":["${value}"]`);
}, 50000);

test("An over-length terminal answer publishes failure and aborts an outstanding assignment", async () => {
	await using clean = new AsyncDisposableStack();
	let round = 0;
	const release = Promise.withResolvers<void>();
	const { endpoint } = startResponses(async (body) => {
		if (String(body.instructions).includes("Execute the assigned mission")) {
			if (++round === 1)
				return [{ name: "spawn_agent", id: "worker", args: { message: "Hold this assignment." } }];
			return "x".repeat(1025);
		}
		if (!String(body.instructions).includes("Coordinate missions")) await release.promise;
		return "NO_REPLY";
	});
	clean.defer(() => endpoint.stop(true));
	const p = await startMissionProject(clean, endpoint.url.origin, 1);
	clean.defer(() => release.resolve());
	const id = "01J9MANT000000000000000083";
	await p.dispatch(id, `thr_${id}`, "Record terminal failure with open work.");
	const report = JSON.stringify(await p.briefing("Terminal summary exceeds 1,024 characters."));
	expect(report).toContain('"outcome":"failed"');
	expect(report).toContain('"outcome":"cancelled"');
	expect(report).not.toContain("x".repeat(1024));
}, 40000);

test("Interrupting a live Mission turn publishes its cancelled outcome", async () => {
	await using clean = new AsyncDisposableStack();
	const running = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const { endpoint } = startResponses(async (body) => {
		if (String(body.instructions).includes("Execute the assigned mission")) {
			running.resolve();
			await release.promise;
		}
		return "NO_REPLY";
	});
	clean.defer(() => endpoint.stop(true));
	const p = await startMissionProject(clean, endpoint.url.origin, 1);
	clean.defer(() => release.resolve());
	const id = "01J9MANT000000000000000088",
		thread = `thr_${id}`;
	await p.dispatch(id, thread, "Wait for an interrupt.");
	await running.promise;
	await p.home.call("thread.interrupt", { thread, queue: "keep" });
	const result = await p.briefing('"outcome":"cancelled"');
	expect(JSON.stringify(result)).toContain('"outcome_summary"');
}, 40000);

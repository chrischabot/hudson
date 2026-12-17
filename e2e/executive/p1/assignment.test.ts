import { expect, test } from "bun:test";
import { viewMissionBriefing } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { startMissionProject } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

test("J04 backstage Ops releases parallel build assignments with collision and target-host model refusal", async () => {
	await using clean = new AsyncDisposableStack();
	const conclude = Promise.withResolvers<void>();
	let target = "",
		round = 0,
		collision = false,
		started = 0;
	const slugs: string[] = [];
	const { endpoint, dispatchFromRoom } = startResponses(
		async (body) => {
			const text = JSON.stringify(body.input);
			const role = String(body.instructions);
			if (role.includes("Coordinate missions")) return "Recorded the delegated assignment.";
			if (role.includes("Execute the assigned mission")) {
				switch (round++) {
					case 0:
						return [
							{
								name: "spawn_agent",
								id: "build",
								args: {
									target_host: target,
									message: "Build the site",
									model_family: "vision",
									allow_fallback: true,
									write_paths: ["site/src/"],
								},
							},
						];
					case 1:
						return [
							{
								name: "spawn_agent",
								id: "collision",
								args: {
									target_host: target,
									message: "Writer collision",
									write_paths: ["SITE/./src/screens"],
								},
							},
						];
					case 2:
						collision = text.includes("Home refused");
						return [
							{
								name: "spawn_agent",
								id: "strict",
								args: {
									target_host: target,
									message: "Strict disabled model",
									model_family: "vision",
									allow_fallback: false,
									write_paths: ["config"],
								},
							},
							{
								name: "spawn_agent",
								id: "review",
								args: {
									target_host: target,
									message: "Independently review the package",
									agent_type: "reviewer",
									write_paths: ["report"],
								},
							},
						];
					case 3:
						return [{ name: "await", id: "await", args: { mode: "all", timeout_s: 15 } }];
					default:
						return text.includes("failed") && text.includes("succeeded")
							? "Build and review completed with one model refusal."
							: "Expected assignment evidence is missing.";
				}
			}
			if (text.includes("Build the site") || text.includes("Independently review the package")) {
				started++;
				slugs.push(String(body.model));
				await conclude.promise;
			}
			return "Verified.";
		},
		["gpt-5.2-codex", "gpt-5.2-pro"],
	);
	clean.defer(() => endpoint.stop(true));
	const p = await startMissionProject(clean, endpoint.url.origin, 2);
	clean.defer(() => conclude.resolve());
	target = p.hosts[1]?.hostId ?? "";
	const dispatched = await dispatchFromRoom(clean, p.home, "Build and review the site in parallel");
	await until(async () => (started === 2 ? true : undefined));
	const pending = await p.mission(dispatched.id);
	expect(pending?.state).toMatch(/reserved|running|waiting/u);
	expect(collision).toBe(true);
	expect(slugs.sort()).toEqual(["gpt-5.2-codex", "gpt-5.2-pro"]);
	conclude.resolve();
	expect(
		JSON.stringify(await p.briefing("Build and review completed with one model refusal.")).match(
			/"outcome_summary"/g,
		),
	).toHaveLength(1);
	await viewMissionBriefing(clean, p.home, "Build and review completed with one model refusal.");
}, 45000);

test("Specialist can delegate a same-host subpath and reclaim it after its leaf finishes", async () => {
	await using clean = new AsyncDisposableStack();
	const release = Promise.withResolvers<void>();
	let parent = 0,
		mission = 0,
		leaf = 0,
		denial = "",
		secondWrite = "";
	const patch = (id: string, file: string) => [
		{
			name: "apply_patch",
			id,
			args: { input: `*** Begin Patch\n*** Add File: ${file}\n+verified\n*** End Patch` },
		},
	];
	const { endpoint } = startResponses(async (body) => {
		const input = body.input as { call_id?: string; output?: string }[],
			text = JSON.stringify(input),
			role = String(body.instructions);
		const output = (id: string) => input.find((i) => i.call_id === id && i.output)?.output ?? "";
		if (role.includes("Execute the assigned mission")) {
			if (++mission === 1)
				return [
					{
						name: "spawn_agent",
						id: "specialist",
						args: {
							agent_type: "specialist",
							message: "Delegate directory work.",
							write_paths: ["src"],
						},
					},
				];
			if (mission === 2) return [{ name: "await", id: "wait-specialist", args: { mode: "all" } }];
			return text.includes("Parent reclaimed the directory.")
				? "Delegation verified."
				: "Assignment evidence missing.";
		}
		if (role.includes("Coordinate missions")) return "NO_REPLY";
		if (text.includes("Delegate directory work.")) {
			switch (++parent) {
				case 1:
					return [
						{
							name: "spawn_agent",
							id: "leaf",
							args: { message: "Implement the delegated file.", write_paths: ["src/pkg"] },
						},
					];
				case 2:
					return patch("blocked", "src/pkg/parent.txt");
				case 3:
					denial = output("blocked");
					return patch("sibling", "src/other.txt");
				case 4:
					secondWrite = output("sibling");
					release.resolve();
					return [{ name: "await", id: "wait-leaf", args: { mode: "all" } }];
				case 5:
					return patch("reclaimed", "src/pkg/parent.txt");
				default:
					return output("reclaimed").includes("parent.txt")
						? "Parent reclaimed the directory."
						: "Missing parent write.";
			}
		}
		if (++leaf === 1) {
			await release.promise;
			return patch("child-write", "src/pkg/leaf.txt");
		}
		return output("child-write").includes("leaf.txt")
			? "Leaf wrote its file."
			: "Leaf write failed.";
	});
	clean.defer(() => endpoint.stop(true));
	const p = await startMissionProject(clean, endpoint.url.origin, 1);
	clean.defer(() => release.resolve());
	const id = "01J9MANT000000000000000085";
	await p.dispatch(id, `thr_${id}`, "Verify recursive assignment writes.");
	await p.briefing("Delegation verified.");
	expect(denial).toContain("active child owns");
	expect(secondWrite).toContain("other.txt");
	expect(leaf).toBe(2);
}, 45000);

import { expect, test } from "bun:test";
import { viewMissionBriefing } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { startMissionProject } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

test("J28 Mission crosses its 80k hard cut with an open member and reuses the exact checkpoint bytes after restart", async () => {
	await using clean = new AsyncDisposableStack();
	const release = Promise.withResolvers<void>();
	const normal: string[] = [],
		cuts: string[] = [];
	let round = 0,
		opens = 0,
		target = "";
	const model = startResponses(async (body) => {
		const role = String(body.instructions);
		const input = JSON.stringify(body.input);
		if (
			role.includes("Write a handoff checkpoint") ||
			input.includes("Write a handoff checkpoint")
		) {
			cuts.push(input.includes("Write a handoff checkpoint") ? input : role);
			return "The open member is verifying the component.";
		}
		if (role.includes("Execute the assigned mission")) {
			if (round++ === 0)
				return [
					{
						name: "spawn_agent",
						id: "member",
						args: {
							target_host: target,
							message: "Independent long verification",
							write_paths: ["checks"],
						},
					},
				];
			if (round === 2) return "Waiting for independent verification.";
			normal.push(JSON.stringify(body));
			return input.includes("succeeded")
				? "Verified final member."
				: `Mission update ${normal.length}.`;
		}
		if (role.includes("Coordinate missions")) return "NO_REPLY";
		opens++;
		await release.promise;
		return "Verified once.";
	});
	clean.defer(() => model.endpoint.stop(true));
	const p = await startMissionProject(clean, model.endpoint.url.origin, 2);
	clean.defer(() => release.resolve());
	const workerHost = p.hosts[1];
	if (!workerHost) throw new Error("Missing second host");
	target = workerHost.hostId;
	const { id: mission, thread } = await model.dispatchFromRoom(
		clean,
		p.home,
		"Preserve the independent member through the checkpoint.",
	);
	await until(async () => ((await p.mission(mission))?.state === "running" ? true : undefined));
	await until(async () => (opens === 1 ? true : undefined));
	const send = async (text: string) => {
		const n = normal.length + 1;
		await p.home.call("thread.submit", { thread, text });
		await until(async () =>
			JSON.stringify(
				await p.home.call("thread.entries", {
					thread,
					conversation: "active",
					bodies: "full",
					limit: 6,
				}),
			).includes(`Mission update ${n}.`)
				? true
				: undefined,
		);
	};
	for (let i = 0; i < 16 && !cuts.length; i++) await send(`Batch ${i} ${"x".repeat(42000)}`);
	expect(cuts).toHaveLength(1);
	const prefix = () => {
		const raw = model.requests.findLast((r) => r === normal.at(-1));
		if (!raw) throw Error("Missing captured Mission request");
		const checkpoint = JSON.parse(raw).input.find((x: unknown) =>
			JSON.stringify(x).includes("<hudson_checkpoint"),
		);
		expect(checkpoint).toBeDefined();
		const b = JSON.stringify(checkpoint),
			end = raw.indexOf(b);
		expect(end).toBeGreaterThan(0);
		return raw.slice(0, end + b.length);
	};
	const initial = prefix();
	await send("Inspect checkpoint.");
	expect(prefix()).toBe(initial);
	await p.home.crash();
	await p.home.restart();
	await send("Inspect after restart.");
	expect(prefix()).toBe(initial);
	expect(cuts).toHaveLength(1);
	expect(opens).toBe(1);
	release.resolve();
	await until(async () => ((await p.mission(mission))?.state === "settled" ? true : undefined));
	const events = await p.events();
	const packet = (
		events.rows as {
			op: string;
			changes: {
				packet?: {
					missionId: string;
					outcome_summary: string;
					member_outcomes: { outcome: string }[];
				};
			}[];
		}[]
	)
		.filter((e) => e.op === "mission_settle")
		.flatMap((e) => e.changes.map((c) => c.packet))
		.find((v) => v?.missionId === mission);
	if (!packet) throw new Error("Expected mission settlement packet");
	expect(packet.member_outcomes.map((m) => m.outcome)).toEqual(["succeeded"]);
	await viewMissionBriefing(clean, p.home, packet.outcome_summary);
}, 90000);

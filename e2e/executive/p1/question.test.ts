import { expect, test } from "bun:test";
import { viewMissionBriefing } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { startMissionProject } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

for (const timing of ["before", "after"] as const)
	test("J22 tactical question " +
		timing +
		" a committed Mission wait resumes the same barrier", async () => {
		await using clean = new AsyncDisposableStack();
		const ask = Promise.withResolvers<void>(),
			seal = Promise.withResolvers<void>(),
			finish = Promise.withResolvers<void>();
		let remote = "",
			missionRound = 0,
			workerRound = 0,
			child = "",
			answerCount = 0;
		const barriers: string[] = [];
		const { dispatchFromRoom, endpoint } = startResponses(async (body) => {
			const inputs = body.input as { type?: string; output?: string }[];
			const text = JSON.stringify(inputs);
			const outputs = inputs
				.filter((i) => i.type === "function_call_output")
				.map((i) => String(i.output));
			if (String(body.instructions).includes("Execute the assigned mission")) {
				for (const output of outputs) {
					child ||= output.match(/thr_[0-9A-Z]{26}/)?.[0] ?? "";
					const id = output.match(/"barrierId"\s*:\s*"([0-9A-Z]+)"/)?.[1];
					if (id) barriers.push(id);
				}
				switch (missionRound++) {
					case 0:
						return [
							{
								name: "spawn_agent",
								id: "staff",
								args: { message: "Worker asking for scope", target_host: remote },
							},
							{
								name: "spawn_agent",
								id: "sibling",
								args: { message: "Sibling awaiting completion", target_host: remote },
							},
						];
					case 1:
						await seal.promise;
						return [{ name: "await", id: "wait-1", args: { mode: "all", timeout_s: 14 } }];
					case 2:
						if (!text.includes("Which scope?") || !child)
							return "Missing tactical question or child.";
						return [
							{
								name: "send_input",
								id: "answer",
								args: { target: child, message: "Use the scoped dataset." },
							},
						];
					case 3:
						return [{ name: "await", id: "wait-2", args: { mode: "all", timeout_s: 14 } }];
					default:
						return text.includes("succeeded")
							? "Both assignments are complete."
							: "No terminal outcomes.";
				}
			}
			if (text.includes("Worker asking for scope")) {
				if (workerRound++ === 0) {
					await ask.promise;
					return [
						{ name: "send_input", id: "ask", args: { target: "parent", message: "Which scope?" } },
					];
				}
				if (!text.includes("Use the scoped dataset.")) {
					return [{ name: "await", id: "worker-sleep", args: { mode: "sleep", timeout_s: 10 } }];
				}
				answerCount++;
				return "Scope confirmed.";
			}
			if (text.includes("Sibling awaiting completion")) await finish.promise;
			return "Complete.";
		});
		clean.defer(() => endpoint.stop(true));
		const project = await startMissionProject(clean, endpoint.url.origin, 2);
		clean.defer(() => {
			ask.resolve();
			seal.resolve();
			finish.resolve();
		});
		remote = project.hosts[1]?.hostId ?? "";
		const { thread } = await dispatchFromRoom(clean, project.home, "Coordinate tactical questions");
		const transcript = async () =>
			JSON.stringify(
				await project.home.call("thread.entries", {
					thread,
					conversation: "active",
					bodies: "full",
				}),
			);
		if (timing === "before") {
			ask.resolve();
			await until(async () =>
				(await transcript().catch(() => "")).includes("Which scope?") ? true : undefined,
			);
			seal.resolve();
		} else {
			seal.resolve();
			await until(async () =>
				(await transcript().catch(() => "")).includes("waiting") ? true : undefined,
			);
			ask.resolve();
		}
		await until(async () => (answerCount === 1 ? true : undefined));
		finish.resolve();
		await project.briefing("Both assignments are complete.");
		await viewMissionBriefing(clean, project.home, "Both assignments are complete.");
		expect(answerCount).toBe(1);
		expect(new Set(barriers).size).toBe(1);
	}, 35000);

import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { viewMissionBriefing } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { startMissionProject } from "../driver/mission.ts";
import { startResponses } from "../fixtures/responses.ts";

for (const step of [
	"spawn_agent",
	"materialize",
	"tool-receipt",
	"mission_member_result",
	"writer-wake",
	"mission_settle",
	"settlement-delivery",
	"runner-delivery",
]) {
	for (const side of step === "tool-receipt" ? ["after"] : ["before", "after"]) {
		const stage = `${side}:${step}`;
		const delivery = step === "settlement-delivery" || step === "runner-delivery";
		test(`J17 recovers from SIGKILL ${stage} and publishes one briefing`, async () => {
			await using evidence = new AsyncDisposableStack();
			const previous = process.env.HUDSON_EXECUTIVE_TRACE_DIR;
			const trace =
				delivery && !previous ? await mkdtemp(join(tmpdir(), "hudson-delivery-")) : undefined;
			if (trace) {
				process.env.HUDSON_EXECUTIVE_TRACE_DIR = trace;
				evidence.defer(() => {
					if (previous === undefined) delete process.env.HUDSON_EXECUTIVE_TRACE_DIR;
					else process.env.HUDSON_EXECUTIVE_TRACE_DIR = previous;
					return rm(trace, { recursive: true, force: true });
				});
			}
			await using clean = new AsyncDisposableStack();
			let workerId = "",
				missionRound = 0,
				childTurns = 0,
				opsTurns = 0;
			const release = Promise.withResolvers<void>();
			const spawn = Promise.withResolvers<void>();
			clean.defer(() => spawn.resolve());
			const { endpoint, dispatchFromRoom } = startResponses(async (body) => {
				if (String(body.instructions).includes("Coordinate missions")) {
					if (JSON.stringify(body.input).includes("settled")) opsTurns++;
					return "Ops recorded the receipt.";
				}
				if (String(body.instructions).includes("Execute the assigned mission")) {
					await spawn.promise;
					if (missionRound++ === 0)
						return [
							{
								name: "spawn_agent",
								id: "worker",
								args: { target_host: workerId, message: "Deliver the verification receipt." },
							},
						];
					if (missionRound === 2)
						return [{ name: "await", id: "wait", args: { mode: "all", timeout_s: 90 } }];
					return JSON.stringify(body.input).includes("succeeded")
						? "Verified recovery after process loss."
						: "Result missing.";
				}
				childTurns++;
				await release.promise;
				return "Verified at the worker.";
			});
			clean.defer(() => endpoint.stop(true));
			const project = await startMissionProject(clean, endpoint.url.origin, 3);
			const [home, parent, worker] = project.hosts;
			if (!home || !parent || !worker)
				throw new Error("Expected independent Home, Mission and worker hosts");
			clean.defer(() => release.resolve());
			const target =
				step === "materialize"
					? worker
					: ["writer-wake", "tool-receipt"].includes(step)
						? parent
						: home;
			await target.armCut(stage);
			workerId = worker.hostId;
			const { id } = await dispatchFromRoom(
				clean,
				home,
				"Verify recovery at the worker.",
				parent.hostId,
			);
			spawn.resolve();
			if (!["spawn_agent", "materialize", "tool-receipt"].includes(step)) {
				await until(async () =>
					(await project.mission(id))?.state === "waiting" ? true : undefined,
				);
				release.resolve();
			}
			const cut = await target.cut(stage);
			expect(cut.daemon).toBe(!["writer-wake", "tool-receipt"].includes(step));
			const replay = `after:${step}`;
			if (delivery) await home.pauseAt(replay);
			if (cut.daemon) await target.restart();
			if (delivery) {
				expect(await home.paused(replay)).toBe(cut.requestId);
				await home.resume(replay);
			}
			release.resolve();
			await until(async () => (opsTurns > 0 ? true : undefined), 65000);
			const publication = JSON.stringify(await project.events());
			expect(publication).toContain("Verified recovery after process loss.");
			expect(publication.match(/"outcome_summary"/g)).toHaveLength(1);
			expect(childTurns).toBe(1);
			await viewMissionBriefing(clean, home, "Verified recovery after process loss.");
			expect(opsTurns).toBe(1);
			if (trace) {
				await clean.disposeAsync();
				const events: Record<string, unknown>[] = (
					await readFile(join(trace, "events.jsonl"), "utf8")
				)
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				const submitted = events.filter((row) => row.event === "browser.submission");
				expect(submitted).toHaveLength(1);
				expect(events.filter((row) => row.event === "room.settled")).toEqual([
					expect.objectContaining({
						thread: submitted[0]?.thread,
						requestId: submitted[0]?.requestId,
						outcome: "done",
					}),
				]);
			}
		}, 100000);
	}
}

import { expect, test } from "bun:test";
import { until } from "../executive/driver/host.ts";
import { profileId, projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

type Entry = { kind: string; payload: Record<string, unknown> };
type Runner = { runner_instance_id: string; pid: number } | null;

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH") {
			return false;
		}
		return true;
	}
}

test("SYS-30: a work runner with no subscribers exits once idle and the next message starts it again", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses((request) => {
		const asked = JSON.stringify(request.input).split("Are you there").length - 1;
		return `Answer ${asked}.`;
	});
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 1);
	const [host] = project.hosts;
	if (!host) throw new Error("Expected a host");
	await host.call("host.settings.set", { settings: { "runner.idleWithoutSubscribersMs": 1_500 } });

	const threadId = "thr_01J9MANT000000000000000E30";
	await host.call("thread.create", {
		threadId,
		projectId,
		title: "Idle runner",
		inferenceProfileId: profileId,
	});
	const runner = async () => (await host.call("thread.get", { threadId })).activeRunner as Runner;
	const answered = (count: number) =>
		until(async () => {
			const { entries } = (await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			})) as { entries: Entry[] };
			const texts = entries.filter((e) => e.kind === "assistant" && e.payload.text);
			return texts.length >= count ? texts.map((e) => String(e.payload.text)) : undefined;
		}, 45_000);

	await host.call("thread.submit", { threadId, text: "Are you there?" });
	expect(await answered(1)).toEqual(["Answer 1."]);
	const first = await until(runner, 15_000);
	if (!first) throw new Error("Expected a live runner after the first turn");

	await until(async () => ((await runner()) === null ? true : undefined), 30_000);
	await until(async () => (!isPidAlive(first.pid) ? true : undefined), 10_000);

	await host.call("thread.submit", { threadId, text: "Are you there again?" });
	expect(await answered(2)).toEqual(["Answer 1.", "Answer 2."]);
	const second = await until(runner, 15_000);
	expect(second?.runner_instance_id).not.toBe(first.runner_instance_id);
}, 120_000);

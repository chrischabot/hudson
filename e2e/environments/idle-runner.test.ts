import { expect, test } from "bun:test";
import { readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { until } from "../executive/driver/host.ts";
import { profileId, projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { openRoom } from "../settings/room.ts";

type Entry = { kind: string; payload: Record<string, unknown> };
type Runner = { runner_instance_id: string; pid: number; writer_epoch: number } | null;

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

test("SYS-30: a runner whose host never comes back leaves on its own and the next host answers the message", async () => {
	await using clean = new AsyncDisposableStack();
	const asked = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<void>();
	const { endpoint } = startResponses(async (request) => {
		if (JSON.stringify(request.input).includes("Are you there")) {
			asked.resolve();
			await answer.promise;
		}
		return "Still here.";
	});
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 1);
	const [host] = project.hosts;
	if (!host) throw new Error("Expected a host");
	const threadId = "thr_01J9MANT000000000000000E31";
	await host.call("thread.create", {
		threadId,
		projectId,
		title: "Lost host",
		inferenceProfileId: profileId,
	});
	await host.call("thread.submit", { threadId, text: "Are you there?" });
	await asked.promise;
	const { pid } = (await host.call("thread.get", { threadId })).activeRunner as { pid: number };

	await host.crash();
	answer.resolve();
	expect(isPidAlive(pid)).toBe(true);
	const clock = join(host.home, "runner-clock");
	let skewMs = 0;
	await until(async () => {
		skewMs += 130_000;
		await writeFile(clock, String(skewMs));
		return isPidAlive(pid) ? undefined : true;
	}, 20_000);
	await rm(clock);
	expect(await readdir(join(host.home, "crashes")).catch(() => [])).toEqual([]);

	await host.restart();
	const texts = await until(async () => {
		const { entries } = (await host.call("thread.entries", {
			thread: threadId,
			conversation: "active",
			bodies: "full",
		})) as { entries: Entry[] };
		return entries.some((e) => e.payload.kind === "run_end")
			? entries.filter((e) => e.kind === "assistant").map((e) => e.payload.text)
			: undefined;
	}, 45_000);
	expect(texts).toEqual(["Still here."]);
}, 120_000);

async function hostWith(settings: Record<string, number>, clean: AsyncDisposableStack) {
	const { endpoint } = startResponses(() => "Here.");
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 1);
	const [host] = project.hosts;
	if (!host) throw new Error("Expected a host");
	await host.call("host.settings.set", { settings });
	const create = async (n: number) => {
		const threadId = `thr_01J9MANT000000000000000E${40 + n}`;
		await host.call("thread.create", {
			threadId,
			title: `Thread ${n}`,
			inferenceProfileId: profileId,
		});
		return threadId;
	};
	const runner = async (threadId: string) =>
		(await host.call("thread.get", { threadId })).activeRunner as Runner;
	return { host, create, runner };
}

test("looking through many threads leaves only the last few of their runners loaded", async () => {
	await using clean = new AsyncDisposableStack();
	const { host, create, runner } = await hostWith({ "runner.idleUnwatchedLimit": 2 }, clean);
	const threads: string[] = [];
	for (let n = 0; n < 5; n++) threads.push(await create(n));
	for (const thread of threads)
		await host.call("thread.entries", { thread, conversation: "active", bodies: "full" });
	const loaded = () => Promise.all(threads.map(async (id) => (await runner(id)) !== null));
	expect(await loaded()).toEqual([true, true, true, true, true]);
	const left = await until(async () => {
		const now = await loaded();
		return now.filter(Boolean).length <= 2 ? now : undefined;
	}, 30_000);
	expect(left).toEqual([false, false, false, true, true]);
}, 120_000);

test("typing in a thread whose runner was unloaded starts it again before the message is sent", async () => {
	await using clean = new AsyncDisposableStack();
	const { host, create, runner } = await hostWith({ "runner.idleWithSubscribersMs": 3_000 }, clean);
	const threadId = await create(9);
	const { page } = await openRoom(clean, { home: host.home, threadId });
	const composer = page.getByRole("textbox", { name: "Message composer" });
	const send = page.getByRole("button", { name: "Send message" });
	const answers = page.getByText("Here.", { exact: true });
	await composer.fill("Hello?");
	await send.click();
	await answers.first().waitFor();

	await until(async () => ((await runner(threadId)) === null ? true : undefined), 30_000);
	const reread = await page.waitForRequest((request) => request.url().includes("/room/events"));
	await reread.response();
	expect(await runner(threadId)).toBeNull();

	await composer.pressSequentially("Are");
	const started = await until(async () => (await runner(threadId)) ?? undefined, 15_000);
	expect(started.writer_epoch).toBe(2);
	await composer.pressSequentially(" you there?");
	await send.click();
	await until(async () => ((await answers.count()) === 2 ? true : undefined), 15_000);
	expect((await runner(threadId))?.runner_instance_id).toBe(started.runner_instance_id);
}, 120_000);

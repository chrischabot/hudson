import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { until } from "../executive/driver/host.ts";
import { profileId, projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { installDoubles } from "./doubles.ts";

const image = `registry.example/hudson-tools@sha256:${"c".repeat(64)}`;

type Entry = { kind: string; payload: Record<string, unknown> };
type Sandbox = { sandboxId: string; threadId: string; state: string; epoch: number };

test("UJ-06: a tools sandbox runs the thread's commands, pauses when idle and resumes on the next message", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const outputs: string[] = [];
	const { endpoint } = startResponses((request) => {
		for (const item of request.input as { type?: string; output?: unknown }[])
			if (item.type === "function_call_output") outputs.push(String(item.output));
		const input = JSON.stringify(request.input);
		const asked = input.split("Where are you").length - 1;
		const ran = input.split('"function_call_output"').length - 1;
		return ran < asked
			? [{ name: "exec_command", args: { cmd: "pwd" }, id: `call-${asked}` }]
			: `Ran ${ran} commands.`;
	});
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 1);
	const [host] = project.hosts;
	if (!host) throw new Error("Expected a host");

	expect(await host.call("sandbox.preflight", { spec: { provider: "docker" } })).toMatchObject({
		keptBy: "host",
		provider: "docker",
		admission: "ready",
	});
	expect(await host.call("sandbox.preflight", { spec: { provider: "e2b" } })).toMatchObject({
		admission: "provider_unavailable",
	});

	const threadId = "thr_01J9MANT000000000000000E21";
	await host.call("thread.create", {
		threadId,
		projectId,
		title: "Sandboxed tools",
		inferenceProfileId: profileId,
		placement: {
			sandbox: { mode: "tools", provider: "docker", image: { kind: "oci", ref: image } },
		},
	});
	const sandbox = async () =>
		((await host.call("environment.list")).sandboxes as Sandbox[]).find(
			(s) => s.threadId === threadId,
		);
	expect(await sandbox()).toMatchObject({ state: "running", epoch: 1 });

	const turn = async (count: number) => {
		await host.call("thread.submit", { threadId, text: "Where are you?" });
		return until(async () => {
			const { entries } = (await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			})) as { entries: Entry[] };
			return entries.filter((e) => e.kind === "assistant" && e.payload.text).length >= count
				? entries
				: undefined;
		}, 45000);
	};
	await turn(1);
	const execs = await doubles.execs();
	expect(execs).toHaveLength(1);
	const [first] = execs as { container: string; workdir: string; command: string[] }[];
	expect(first?.command).toEqual(["hudson", "sandbox", "tools-proxy", "serve", "--token-stdin"]);
	expect(first?.command).not.toContain("--token");
	expect(first?.command.some((arg) => /^[a-f0-9]{32,}$/u.test(arg))).toBe(false);
	expect(realpathSync(first?.workdir ?? "")).toEndWith(`/${threadId}/workspace`);
	expect(outputs.at(-1)).toContain(threadId);

	await host.call("host.settings.set", { settings: { "sandbox.idlePauseMin": 0 } });
	const paused = await until(async () => {
		const row = await sandbox();
		return row?.state === "paused" ? row : undefined;
	}, 45000);
	expect((await doubles.engineState()).boxes[first?.container ?? ""]?.running).toBe(false);

	await host.call("host.settings.set", { settings: { "sandbox.idlePauseMin": 30 } });
	await turn(2);
	expect(await sandbox()).toMatchObject({ state: "running", epoch: 2 });
	expect(await doubles.execs()).toHaveLength(2);

	const released = await doubles.cli(host.home, [
		"sandbox",
		"release",
		"--params",
		JSON.stringify({ sandboxId: paused.sandboxId }),
		"--json",
	]);
	expect(released.code).toBe(0);
	expect(await sandbox()).toMatchObject({ state: "released" });
	expect((await doubles.engineState()).boxes[first?.container ?? ""]).toBeUndefined();
	const listed = await doubles.cli(host.home, ["sandbox", "status", "--json"]);
	expect(
		(JSON.parse(listed.stdout).sandboxes as Sandbox[]).find((s) => s.threadId === threadId),
	).toMatchObject({ state: "released" });
}, 180000);

test("SYS-30: a scheduled wake, not only thread.submit, resumes a paused tools sandbox before the turn runs its command", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const { endpoint } = startResponses((request) => {
		const input = request.input as { type?: string }[];
		return input.at(-1)?.type === "function_call_output"
			? "Ran it."
			: [{ name: "exec_command", args: { cmd: "pwd" }, id: `call-${input.length}` }];
	});
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 1);
	const [host] = project.hosts;
	if (!host) throw new Error("Expected a host");

	const threadId = "thr_01J9MANT000000000000000E31";
	const completed = (count: number) =>
		until(async () => {
			const { entries } = (await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			})) as { entries: Entry[] };
			if (
				entries.filter((e) => e.kind === "assistant" && e.payload.text === "Ran it.").length < count
			)
				return undefined;
			return entries.filter(
				(e) => e.kind === "tool_result" && e.payload.toolName === "exec_command",
			);
		}, 45000);
	await host.call("thread.create", {
		threadId,
		projectId,
		title: "Woken sandbox",
		inferenceProfileId: profileId,
		placement: {
			sandbox: { mode: "tools", provider: "docker", image: { kind: "oci", ref: image } },
		},
	});
	const sandbox = async () =>
		((await host.call("environment.list")).sandboxes as Sandbox[]).find(
			(s) => s.threadId === threadId,
		);
	await host.call("thread.submit", { threadId, text: "Where are you?" });
	const first = await completed(1);
	expect(first).toHaveLength(1);
	expect(first[0]?.payload.isError).toBe(false);
	expect(JSON.stringify(first[0]?.payload.result)).toContain(threadId);

	await host.call("host.settings.set", { settings: { "sandbox.idlePauseMin": 0 } });
	await until(async () => ((await sandbox())?.state === "paused" ? true : undefined), 45000);
	await host.call("host.settings.set", { settings: { "sandbox.idlePauseMin": 30 } });

	await host.call("schedule.create", {
		threadId,
		exact: true,
		spec: { at: new Date(Date.now() + 500).toISOString() },
	});
	const second = await completed(2);
	expect(second).toHaveLength(2);
	expect(second[1]?.payload.isError).toBe(false);
	expect(JSON.stringify(second[1]?.payload.result)).toContain(threadId);
	expect(await sandbox()).toMatchObject({ state: "running", epoch: 2 });
	const [, woken] = (await doubles.execs()) as { container: string; command: string[] }[];
	expect(woken?.command).toEqual(["hudson", "sandbox", "tools-proxy", "serve", "--token-stdin"]);
	expect((await doubles.engineState()).boxes[woken?.container ?? ""]?.running).toBe(true);
}, 180000);

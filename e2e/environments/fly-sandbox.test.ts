import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeCall } from "@hudson/host/fleet";
import * as Effect from "effect/Effect";
import { startHost, until } from "../executive/driver/host.ts";
import { profileId, projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { installDoubles } from "./doubles.ts";
import { startFlyDouble } from "./fly-double.ts";

const image = `registry.example/hudson-guest@sha256:${"d".repeat(64)}`;
const token = "fly-double-token";

type Sandbox = { sandboxId: string; threadId: string | null; custody: string; state: string };

test("SYS-30: a whole-thread Fly sandbox enrols its guest over an authenticated link, runs a placed thread and releases its machine", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const fly = await startFlyDouble({
		dir: doubles.dir,
		token,
		hudson: join(doubles.dir, "hudson"),
	});
	clean.defer(fly.stop);
	const { endpoint } = startResponses(() => "Unused.");
	clean.defer(() => endpoint.stop(true));
	const parent = await startHost(endpoint.url.origin);
	clean.defer(parent.stop);

	await expect(
		parent.call("host.add", { mode: "sandbox", provider: "fly", image, cpu: 1, memoryMb: 1024 }),
	).rejects.toThrow(/Fly Machines API token/u);
	await parent.call("host.settings.set", {
		settings: { "sandbox.fly.endpoint": fly.api, "sandbox.fly.edge": fly.edge },
	});
	await parent.call("sandbox.provider.set", { provider: "fly", key: token });

	const started = (await parent.call("host.add", {
		mode: "sandbox",
		provider: "fly",
		image,
		region: "ams",
		cpu: 1,
		memoryMb: 1024,
	})) as Sandbox;
	expect(started).toMatchObject({ custody: "host_kept", state: "running" });
	const name = started.sandboxId;

	const [machine] = fly.machines();
	expect(fly.machines()).toHaveLength(1);
	expect(machine).toMatchObject({
		region: "ams",
		state: "started",
		config: {
			image,
			guest: { cpus: 1, memory_mb: 1024 },
			init: { exec: ["hudson", "container-init"] },
			mounts: [{ path: "/var/lib/hudson" }],
			services: [
				{ protocol: "tcp", internal_port: 8080, ports: [{ port: 443, handlers: ["tls", "http"] }] },
			],
		},
	});
	expect(fly.ips(machine?.app ?? "")).toEqual([expect.objectContaining({ shared: true })]);
	expect(JSON.stringify(machine?.config.env)).not.toContain(token);

	const guest = await until(async () => {
		const detail = await parent.call("host.detail", { host: name }).catch(() => undefined);
		const facts = (detail?.facts ?? {}) as Record<string, unknown>;
		return detail?.state === "ready" && facts.enrolment ? detail : undefined;
	}, 60000);
	expect(guest).toMatchObject({ mode: "sandbox", facts: { enrolment: { epoch: 1 } } });

	const threadId = "thr_01J9MANT000000000000000F51";
	const placed = await parent.call("thread.create", {
		threadId,
		title: "Runs on Fly",
		placement: { host: name },
	});
	expect(placed.hostId).toBe(guest.hostId);
	const viaGuest = doubles.viaProxy(parent.home, name);
	const listed = (await viaGuest("thread.list", {})).threads as { threadId: string }[];
	expect(listed.map((t) => t.threadId)).toContain(threadId);

	const { route } = (await parent.call("host.route", { host: name })) as { route: string[] };
	const stranger = await mkdtemp(join(tmpdir(), "hh-fly-stranger-"));
	clean.defer(() => rm(stranger, { recursive: true, force: true }));
	const forged = route.map((arg, i) => (route[i - 1] === "--home" ? stranger : arg));
	await expect(Effect.runPromise(routeCall(forged, "thread.list", {}, 20_000))).rejects.toThrow();

	const release = await doubles.cli(parent.home, [
		"sandbox",
		"release",
		"--params",
		JSON.stringify({ sandboxId: name }),
		"--json",
	]);
	expect(release.code).toBe(0);
	expect(JSON.parse(release.stdout)).toMatchObject({ state: "released" });
	expect(fly.machines()).toHaveLength(0);
	expect(fly.volumes()).toHaveLength(0);
	await until(async () => {
		const hosts = (await parent.call("host.list")).hosts as { name: string }[];
		return hosts.some((h) => h.name === name) ? undefined : true;
	}, 30000);
}, 240000);

test("SYS-30: a Fly tools sandbox runs the thread's commands on its machine against the Fly Machines API", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const fly = await startFlyDouble({
		dir: doubles.dir,
		token,
		hudson: join(doubles.dir, "hudson"),
	});
	clean.defer(fly.stop);
	const outputs: string[] = [];
	const { endpoint } = startResponses((request) => {
		const input = request.input as { type?: string; output?: unknown }[];
		for (const item of input)
			if (item.type === "function_call_output") outputs.push(String(item.output));
		return input.at(-1)?.type === "function_call_output"
			? "Wrote the note."
			: [
					{
						name: "exec_command",
						args: { cmd: "echo written-on-fly > note.txt && cat note.txt" },
						id: `call-${input.length}`,
					},
				];
	});
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 1);
	const [host] = project.hosts;
	if (!host) throw new Error("Expected a host");
	await host.call("host.settings.set", { settings: { "sandbox.fly.endpoint": fly.api } });
	await host.call("sandbox.provider.set", { provider: "fly", key: token });

	const threadId = "thr_01J9MANT000000000000000F52";
	await host.call("thread.create", {
		threadId,
		projectId,
		title: "Fly tools",
		inferenceProfileId: profileId,
		placement: {
			sandbox: {
				mode: "tools",
				provider: "fly",
				image: { kind: "oci", ref: image },
				region: "ams",
				cpu: 1,
				memoryMb: 1024,
			},
		},
	});
	const sandbox = async () =>
		((await host.call("environment.list")).sandboxes as Sandbox[]).find(
			(s) => s.threadId === threadId,
		);
	expect(await sandbox()).toMatchObject({ custody: "tools_only", state: "running" });
	const [volume] = fly.volumes();
	expect(fly.machines()[0]?.config.mounts).toEqual([
		{ volume: volume?.id ?? "", path: "/workspace" },
	]);

	await host.call("thread.submit", { threadId, text: "Write a note." });
	await until(
		async () => (outputs.some((o) => o.includes("written-on-fly")) ? true : undefined),
		60000,
	);
	expect(await readFile(join(fly.volumeDir(volume?.id ?? ""), "note.txt"), "utf8")).toBe(
		"written-on-fly\n",
	);
	const execs = (await readFile(join(doubles.dir, "fly-exec.log"), "utf8")).trim().split("\n");
	expect(execs.length).toBeGreaterThan(0);

	const row = await sandbox();
	await host.call("sandbox.release", { sandboxId: row?.sandboxId });
	expect(await sandbox()).toMatchObject({ state: "released" });
	expect(fly.machines()).toHaveLength(0);
	expect(fly.volumes()).toHaveLength(0);
}, 240000);

import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { installDoubles } from "./doubles.ts";

const image = `registry.example/hudson-guest@sha256:${"a".repeat(64)}`;

test("UJ-05: a container host keeps its identity across stop, start, recreate and engine loss, then is destroyed with its volumes", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const { endpoint } = startResponses(() => "Unused.");
	clean.defer(() => endpoint.stop(true));
	const parent = await startHost(endpoint.url.origin);
	clean.defer(parent.stop);

	const engines = await doubles.cli(parent.home, ["container", "engines", "--json"]);
	expect(engines.code).toBe(0);
	expect(JSON.parse(engines.stdout).engines).toEqual([
		expect.objectContaining({ kind: "docker", version: "27.1.0", available: true }),
		expect.objectContaining({ kind: "apple", available: true, boundary: "vm" }),
	]);

	const created = await doubles.cli(parent.home, [
		"container",
		"create",
		"--params",
		JSON.stringify({ name: "lab", engine: "docker", image, limits: { cpus: 1, memoryMiB: 512 } }),
		"--json",
	]);
	expect(created.code).toBe(0);
	const box = JSON.parse(created.stdout) as { containerHostId: string; state: string };
	expect(box).toMatchObject({ state: "running", name: "lab", engine: "docker" });
	const id = box.containerHostId;

	const ready = () =>
		until(async () => {
			const detail = await parent.call("host.detail", { host: id }).catch(() => undefined);
			return detail?.state === "ready" && typeof detail.hostId === "string" ? detail : undefined;
		}, 45000);
	const guest = await ready();
	expect(guest.hostId).not.toBe(parent.hostId);
	expect(guest).toMatchObject({ mode: "container" });
	const route = doubles.viaProxy(parent.home, id);
	expect(await route("host.identity", {})).toMatchObject({ hostId: guest.hostId });

	await expect(
		parent.call("container.create", { name: "lab", engine: "docker", image }),
	).rejects.toThrow();
	await expect(
		parent.call("container.create", {
			name: "vm",
			engine: "apple",
			image,
			options: { privileged: true },
		}),
	).rejects.toThrow(/privileged/iu);
	await expect(
		parent.call("container.create", { name: "loose", engine: "docker", image: "ubuntu:latest" }),
	).rejects.toThrow(/digest/iu);

	const stopped = await parent.call("container.stop", { containerHostId: id });
	expect(stopped).toMatchObject({ state: "stopped" });
	expect((await doubles.engineState()).boxes[`hudson-${id}`]?.running).toBe(false);
	expect(await parent.call("host.detail", { host: id })).toMatchObject({ state: "stopped" });

	expect(await parent.call("container.start", { containerHostId: id })).toMatchObject({
		state: "running",
	});
	expect((await ready()).hostId).toBe(guest.hostId);

	await parent.call("container.recreate", {
		containerHostId: id,
		changes: { limits: { cpus: 2, memoryMiB: 1024 } },
	});
	expect((await doubles.engineState()).boxes[`hudson-${id}`]).toMatchObject({
		cpus: "2",
		memory: "1024m",
		running: true,
	});
	expect((await doubles.engineCalls()).some((call) => call[0] === "update")).toBe(true);

	await parent.call("container.recreate", {
		containerHostId: id,
		changes: { image: `registry.example/hudson-guest@sha256:${"b".repeat(64)}` },
	});
	expect((await ready()).hostId).toBe(guest.hostId);

	const pid = (await doubles.engineState()).boxes[`hudson-${id}`]?.pid;
	expect(pid).toBeNumber();
	process.kill(pid as number, "SIGKILL");
	await until(async () => {
		const detail = await parent.call("host.detail", { host: id });
		return detail.state !== "ready" ? detail : undefined;
	}, 30000);
	await parent.crash();
	await parent.restart();
	expect((await ready()).hostId).toBe(guest.hostId);

	await expect(parent.call("container.destroy", { containerHostId: id })).resolves.toMatchObject({
		state: "destroyed",
	});
	const after = await doubles.engineState();
	expect(after.boxes[`hudson-${id}`]).toBeUndefined();
	expect(after.volumes.filter((v) => v.includes(id))).toEqual([]);
	const hosts = (await parent.call("host.list")).hosts as { name: string }[];
	expect(hosts.map((h) => h.name)).toEqual(["local"]);
}, 180000);

test("UJ-05: a container refused for a setting its engine cannot honour leaves nothing behind", async () => {
	await using clean = new AsyncDisposableStack();
	await installDoubles(clean);
	const { endpoint } = startResponses(() => "Unused.");
	clean.defer(() => endpoint.stop(true));
	const parent = await startHost(endpoint.url.origin);
	clean.defer(parent.stop);
	const vm = { name: "vm", engine: "apple", image };
	const options = { privileged: true };
	const listed = async () =>
		((await parent.call("environment.list")).containers as { name: string; state: string }[]).map(
			({ name, state }) => `${name} ${state}`,
		);

	await expect(parent.call("container.create", { ...vm, options })).rejects.toThrow(/privileged/iu);
	expect(await listed()).toEqual([]);

	const { containerHostId } = await parent.call("container.create", vm);
	await expect(
		parent.call("container.recreate", { containerHostId, changes: { options } }),
	).rejects.toThrow(/privileged/iu);
	expect(await listed()).toEqual(["vm running"]);
}, 60000);

test("UJ-05: a container destroyed while a restarted host is still starting it stays destroyed", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const { endpoint } = startResponses(() => "Unused.");
	clean.defer(() => endpoint.stop(true));
	const parent = await startHost(endpoint.url.origin);
	clean.defer(parent.stop);

	const { containerHostId: id } = await parent.call("container.create", {
		name: "lab",
		engine: "docker",
		image,
	});
	await until(async () => {
		const detail = await parent.call("host.detail", { host: id }).catch(() => undefined);
		return detail?.state === "ready" ? detail : undefined;
	}, 45000);
	await parent.crash();
	process.kill((await doubles.engineState()).boxes[`hudson-${id}`]?.pid as number, "SIGKILL");
	writeFileSync(join(doubles.dir, "slow-start"), "");
	await parent.restart();
	const reached = async (step: string) =>
		existsSync(join(doubles.dir, `slow-start-${step}`)) || undefined;
	await until(() => reached("reached"), 30000);

	expect(await parent.call("container.destroy", { containerHostId: id })).toMatchObject({
		state: "destroyed",
	});
	await until(() => reached("ended"));
	expect(readFileSync(join(doubles.dir, "slow-start-ended"), "utf8")).toBe("kept");
	expect((await doubles.engineState()).boxes[`hudson-${id}`]).toBeUndefined();
	const hosts = (await parent.call("host.list")).hosts as { name: string }[];
	expect(hosts.map((h) => h.name)).toEqual(["local"]);
	await expect(parent.call("container.start", { containerHostId: id })).rejects.toThrow(
		/unknown/iu,
	);
}, 180000);

test("Plan 021: container.create rejects mount paths containing commas or control characters before engine invocation", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const { endpoint } = startResponses(() => "Unused.");
	clean.defer(() => endpoint.stop(true));
	const parent = await startHost(endpoint.url.origin);
	clean.defer(parent.stop);

	const mountRoot = mkdtempSync(join(tmpdir(), "hh-p021-mounts-"));
	clean.defer(() => rmSync(mountRoot, { recursive: true, force: true }));
	const badCommaDir = join(mountRoot, "dir,readonly=false");
	const cleanDir = join(mountRoot, "clean-dir");
	mkdirSync(badCommaDir, { recursive: true });
	mkdirSync(cleanDir, { recursive: true });

	for (const source of [
		badCommaDir,
		join(mountRoot, "bad\nline"),
		join(mountRoot, "bad\rline"),
		join(mountRoot, "bad\0nul"),
	]) {
		await expect(
			parent.call("container.create", {
				name: "badmount",
				engine: "docker",
				image,
				mounts: [{ source, readOnly: true }],
			}),
		).rejects.toThrow(/disallowed/iu);
	}

	expect((await doubles.engineCalls()).filter((call) => call[0] === "create")).toEqual([]);

	const created = await parent.call("container.create", {
		name: "goodmount",
		engine: "docker",
		image,
		mounts: [{ source: cleanDir, readOnly: true }],
	});
	expect(created).toMatchObject({ state: "running", name: "goodmount" });
	const createCall = (await doubles.engineCalls()).find((call) => call[0] === "create");
	expect(createCall).toBeDefined();
	expect(
		Array.isArray(createCall) &&
			createCall.includes(`type=bind,source=${cleanDir},target=${cleanDir},readonly`),
	).toBe(true);

	await parent.call("container.destroy", {
		containerHostId: (created as { containerHostId: string }).containerHostId,
	});
}, 120000);

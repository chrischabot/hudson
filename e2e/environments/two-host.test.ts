import { expect, test } from "bun:test";
import { until } from "../executive/driver/host.ts";
import { profileId, projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { installDoubles } from "./doubles.ts";

type Entry = { kind: string; payload: { text?: string } };

test("a second host added over SSH takes a placed thread and answers its turn there", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const { endpoint } = startResponses(() => "The Nile, by most measures.");
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 2);
	const [laptop, server] = project.hosts;
	if (!laptop || !server) throw new Error("Expected two hosts");
	await doubles.sshHost("build-box", server.home);

	const added = await laptop.call("host.add", { mode: "ssh", alias: "build-box" });
	expect(added).toMatchObject({
		name: "build-box",
		mode: "ssh",
		hostId: server.hostId,
		state: "ready",
	});
	expect((await laptop.call("host.list")).hosts).toEqual([
		expect.objectContaining({ name: "local", mode: "local", hostId: laptop.hostId }),
		expect.objectContaining({ name: "build-box", mode: "ssh", hostId: server.hostId }),
	]);
	const detail = await laptop.call("host.detail", { host: "build-box" });
	expect(detail).toMatchObject({ hostId: server.hostId, state: "ready" });
	expect(detail.facts).toMatchObject({ version: expect.any(String), os: expect.any(String) });

	const threadId = "thr_01J9MANT000000000000000E11";
	const created = await laptop.call("thread.create", {
		threadId,
		projectId,
		title: "Placed on the build box",
		inferenceProfileId: profileId,
		placement: { host: "build-box" },
	});
	expect(created.hostId).toBe(server.hostId);
	expect((await server.call("thread.get", { threadId })).thread).toMatchObject({
		host_id: server.hostId,
	});
	await expect(laptop.call("thread.get", { threadId })).rejects.toThrow();

	const remote = doubles.viaProxy(laptop.home, "build-box");
	expect(await remote("host.identity", {})).toMatchObject({ hostId: server.hostId });
	await remote("thread.submit", { threadId, text: "Which river is longest?" });
	const transcript = await until(async () => {
		const { entries } = (await server.call("thread.entries", {
			thread: threadId,
			conversation: "active",
			bodies: "full",
		})) as { entries: Entry[] };
		return entries.some((e) => e.kind === "assistant") ? entries : undefined;
	}, 30000);
	expect(transcript.find((e) => e.kind === "assistant")?.payload.text).toBe(
		"The Nile, by most measures.",
	);

	const logs = (await laptop.call("host.logs", { hostId: server.hostId, limit: 200 })) as {
		lines: Record<string, unknown>[];
	};
	expect(logs.lines.length).toBeGreaterThan(0);
	const own = (await laptop.call("host.logs", { limit: 200 })) as {
		lines: Record<string, unknown>[];
	};
	expect(logs.lines).not.toEqual(own.lines);

	const proxied = await doubles.cli(laptop.home, ["proxy", "--host", "nowhere"]);
	expect(proxied.code).toBe(78);
	expect(proxied.stderr).toContain("no exec route to nowhere");
}, 120000);

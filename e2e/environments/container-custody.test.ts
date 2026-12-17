import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { until } from "../executive/driver/host.ts";
import { profileId, projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { installDoubles } from "./doubles.ts";

const image = `registry.example/hudson-guest@sha256:${"d".repeat(64)}`;
type Entry = { kind: string; payload: { text?: string } };

test("SYS-30: a container host exports its threads before it stops and hands them to its parent before it is destroyed", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const { endpoint } = startResponses(() => "The lighthouse is still lit.");
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 1);
	const parent = project.home;

	const box = await parent.call("container.create", { name: "keep", engine: "docker", image });
	const id = String(box.containerHostId);
	const linked = () =>
		until(async () => {
			const detail = await parent.call("host.detail", { host: id }).catch(() => undefined);
			const facts = (detail?.facts ?? {}) as Record<string, Record<string, unknown> | undefined>;
			return detail?.state === "ready" && facts.enrolment && facts.networks?.[projectId]
				? detail
				: undefined;
		}, 60000);
	const guest = await linked();
	const route = doubles.viaProxy(parent.home, id);

	const kept = "thr_01J9MANT000000000000000E50";
	await parent.call("thread.create", {
		threadId: kept,
		projectId,
		title: "Kept in the box",
		inferenceProfileId: profileId,
		placement: { host: id },
	});
	await route("thread.submit", { threadId: kept, text: "Remember the lighthouse." });
	await until(async () => {
		const { entries } = (await route("thread.entries", {
			thread: kept,
			conversation: "active",
			bodies: "full",
		})) as { entries: Entry[] };
		const turn1Index = entries.findIndex((e) => e.payload.text === "Remember the lighthouse.");
		return turn1Index >= 0 &&
			entries
				.slice(turn1Index + 1)
				.some((e) => e.kind === "assistant" && typeof e.payload.text === "string")
			? true
			: undefined;
	}, 30000);

	const stopped = await parent.call("container.stop", {
		containerHostId: id,
		liveCommands: "stop",
	});
	expect(stopped).toMatchObject({
		state: "stopped",
		exports: { quiesced: true, liveCommands: "stop", threads: [{ threadId: kept }] },
	});
	const exported = (stopped.exports as { threads: { path: string; sha256: string }[] }).threads[0];
	const transcript = await readFile(String(exported?.path), "utf8");
	expect(transcript).toContain("Remember the lighthouse.");
	expect(new Bun.CryptoHasher("sha256").update(transcript).digest("hex")).toBe(
		String(exported?.sha256),
	);
	expect((await doubles.engineState()).boxes[`hudson-${id}`]?.running).toBe(false);

	await parent.call("container.start", { containerHostId: id });
	await linked();
	await until(async () => {
		const status = await route("host.status", {}).catch(() => undefined);
		return Array.isArray(status?.suspensions) && status.suspensions.length === 0 ? true : undefined;
	}, 30000);
	const resumed = (await parent.call("environment.list")).containers as Record<string, unknown>[];
	expect(resumed.find((c) => c.containerHostId === id)).toMatchObject({
		exports: { quiesced: false },
	});

	const stray = "thr_01J9MANT000000000000000E51";
	await parent.call("thread.create", {
		threadId: stray,
		title: "Belongs to no project",
		placement: { host: id },
	});
	await expect(
		parent.call("container.destroy", { containerHostId: id, threads: "evacuate" }),
	).rejects.toThrow(new RegExp(`cannot move here: ${stray}`, "u"));
	expect((await doubles.engineState()).boxes[`hudson-${id}`]?.running).toBe(true);
	await route("thread.delete", { threadId: stray });

	const destroyed = await parent.call("container.destroy", {
		containerHostId: id,
		threads: "evacuate",
	});
	expect(destroyed).toMatchObject({ state: "destroyed" });
	expect((await doubles.engineState()).boxes[`hudson-${id}`]).toBeUndefined();
	expect((await parent.call("thread.get", { threadId: kept })).thread).toMatchObject({
		host_id: parent.hostId,
		placement_state: "here",
		placement_epoch: 2,
	});
	const peers = (await parent.call("host.list")).hosts as { name: string }[];
	expect(peers.map((h) => h.name)).toEqual(["local"]);

	await parent.call("thread.submit", {
		threadId: kept,
		text: "Is it still lit?",
	});
	const after = await until(async () => {
		const { entries } = (await parent.call("thread.entries", {
			thread: kept,
			conversation: "active",
			bodies: "full",
		})) as { entries: Entry[] };
		const turn2Index = entries.findIndex((e) => e.payload.text === "Is it still lit?");
		return turn2Index >= 0 &&
			entries
				.slice(turn2Index + 1)
				.some((e) => e.kind === "assistant" && typeof e.payload.text === "string")
			? entries
			: undefined;
	}, 45000);
	expect(after.map((e) => e.payload.text)).toEqual(
		expect.arrayContaining([
			"Remember the lighthouse.",
			"Is it still lit?",
			"The lighthouse is still lit.",
		]),
	);
	expect(guest.hostId).not.toBe(parent.hostId);
}, 300000);

import { expect, test } from "bun:test";
import { startHost, until } from "../executive/driver/host.ts";
import { profileId, projectId, startMissionProject } from "../executive/driver/mission.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

type Host = Awaited<ReturnType<typeof startMissionProject>>["hosts"][number];
type Entry = { id: number; kind: string; payload: { text?: string } };

const entries = async (host: Host, thread: string) =>
	(
		(await host.call("thread.entries", { thread, conversation: "active", bodies: "full" })) as {
			entries: Entry[];
		}
	).entries.map((e) => `${e.id}:${e.kind}:${e.payload.text ?? ""}`);

const answered = (host: Host, thread: string, count: number) =>
	until(async () => {
		const list = await entries(host, thread).catch(() => []);
		return list.filter((e) => e.includes(":assistant:")).length >= count ? list : undefined;
	}, 30000);

async function travelling(clean: AsyncDisposableStack, thread: string) {
	let answers = 0;
	const { endpoint } = startResponses(() => `Answer ${++answers}.`);
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 2);
	const [source, destination] = project.hosts;
	if (!source || !destination) throw new Error("Expected two hosts");
	await source.call("thread.create", {
		threadId: thread,
		projectId,
		title: "Travelling thread",
		inferenceProfileId: profileId,
	});
	await source.call("thread.submit", { threadId: thread, text: "Which river is longest?" });
	const before = await answered(source, thread, 1);
	return { source, destination, before };
}

const cli = async (host: Host, ...args: string[]) => {
	const proc = Bun.spawn(
		[process.execPath, new URL("../../apps/cli/src/main.ts", import.meta.url).pathname, ...args],
		{ env: { PATH: process.env.PATH, HUDSON_HOME: host.home }, stdout: "pipe", stderr: "pipe" },
	);
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { code, stdout, stderr };
};

const settled = (source: Host, migrationId: string) =>
	until(async () => {
		const status = await source.call("move.status", { migrationId }).catch(() => undefined);
		const row = (status?.migrations as { phase: string }[] | undefined)?.[0];
		return row?.phase === "complete" ? row : undefined;
	}, 60000);

async function assertMoved(
	source: Host,
	destination: Host,
	thread: string,
	before: string[],
	sourceEpoch = 1,
) {
	const atDestination = (await destination.call("thread.get", { threadId: thread })).thread;
	expect(atDestination).toMatchObject({
		host_id: destination.hostId,
		placement_epoch: sourceEpoch + 1,
		placement_state: "here",
	});
	expect((await source.call("thread.get", { threadId: thread })).thread).toMatchObject({
		placement_state: "moved",
		moved_to_host_id: destination.hostId,
		placement_epoch: sourceEpoch,
	});
	const moved = await entries(destination, thread);
	expect(moved.slice(0, before.length)).toEqual(before);
	await expect(entries(source, thread)).rejects.toThrow();
	await destination.call("thread.submit", { threadId: thread, text: "And the widest?" });
	const after = await answered(
		destination,
		thread,
		before.filter((e) => e.includes(":assistant:")).length + 1,
	);
	expect(after.slice(0, before.length)).toEqual(before);
	expect(after.filter((e) => e.endsWith(":user:And the widest?"))).toHaveLength(1);
	expect(new Set(after.map((e) => e.split(":")[0])).size).toBe(after.length);
}

test("a thread moves between hosts and keeps its history under one owner", async () => {
	await using clean = new AsyncDisposableStack();
	const thread = "thr_01J9MANT000000000000000301";
	const { source, destination, before } = await travelling(clean, thread);
	const moved = await cli(source, "thread", "move", thread, "--to", destination.hostId, "--json");
	expect(moved.stderr).toBe("");
	expect(moved.code).toBe(0);
	const { migrationId, phase } = JSON.parse(moved.stdout) as { migrationId: string; phase: string };
	expect(phase).toBe("complete");
	await assertMoved(source, destination, thread, before);
	expect(
		await source.call("thread.move", {
			threadId: thread,
			toHostId: destination.hostId,
			migrationId,
		}),
	).toMatchObject({ migrationId, phase: "complete" });
}, 120000);

test("the owner's CLI relays a move to a host that has no peer route and builds its peer network", async () => {
	await using clean = new AsyncDisposableStack();
	const thread = "thr_01J9MANT000000000000000302";
	let answers = 0;
	const { endpoint } = startResponses(() => `Answer ${++answers}.`);
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 1);
	const source = project.home;
	const destination = await startHost(endpoint.url.origin);
	clean.defer(destination.stop);
	await source.call("thread.create", {
		threadId: thread,
		projectId,
		title: "Bridged thread",
		inferenceProfileId: profileId,
	});
	await source.call("thread.submit", { threadId: thread, text: "Which river is longest?" });
	const before = await answered(source, thread, 1);
	await expect(
		source.call("thread.move", {
			threadId: thread,
			toHostId: destination.hostId,
			migrationId: Bun.randomUUIDv7(),
		}),
	).rejects.toThrow();
	expect((await source.call("thread.get", { threadId: thread })).thread).toMatchObject({
		placement_state: "here",
		placement_epoch: 1,
	});
	const moved = await cli(
		source,
		"thread",
		"move",
		thread,
		"--to",
		destination.hostId,
		"--bridge",
		destination.home,
		"--json",
	);
	expect(moved.stderr).toBe("");
	expect(moved.code).toBe(0);
	const result = JSON.parse(moved.stdout) as { phase: string; relayedExchanges: number };
	expect(result.phase).toBe("complete");
	expect(result.relayedExchanges).toBeGreaterThan(0);
	const sibling = "thr_01J9MANT000000000000000307";
	await destination.call("thread.create", {
		threadId: sibling,
		projectId,
		title: "Another conversation on the same host",
		inferenceProfileId: profileId,
	});
	expect(await Promise.all([entries(destination, sibling), entries(destination, sibling)])).toEqual(
		[[], []],
	);
	await assertMoved(source, destination, thread, before);
	const history = await entries(destination, thread);
	const back = await cli(destination, "thread", "move", thread, "--to", source.hostId, "--json");
	expect(back.stderr).toBe("");
	expect(back.code).toBe(0);
	expect(JSON.parse(back.stdout)).toMatchObject({ phase: "complete" });
	expect((await source.call("thread.get", { threadId: thread })).thread).toMatchObject({
		host_id: source.hostId,
		placement_state: "here",
		placement_epoch: 3,
	});
	expect((await entries(source, thread)).slice(0, history.length)).toEqual(history);
	await expect(entries(destination, thread)).rejects.toThrow();
}, 120000);

test("an idle move relay leaves other chats usable and closing one client releases only its poll", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses();
	clean.defer(() => endpoint.stop(true));
	const { home, hosts } = await startMissionProject(clean, endpoint.url.origin, 2);
	const remote = hosts[1];
	if (!remote) throw new Error("Expected a second host.");
	const threadId = "thr_01J9MANT000000000000000308";
	await remote.call("thread.create", { threadId, projectId, inferenceProfileId: profileId });
	const identity = await home.call("thread.move.bridge", {
		op: "identity",
		threadId,
		peerHostId: remote.hostId,
	});
	const bridge = (op: string, params: Record<string, unknown>) =>
		remote.call("thread.move.bridge", { op, threadId, peerHostId: home.hostId, ...params });
	const open = () =>
		bridge("open", { peerSigningKey: identity.signingKey, peerRoute: identity.route });
	const first = await open();
	const second = await open();
	expect(first.bridgeId).toBeString();
	expect(second.bridgeId).toBeString();
	expect(first.bridgeId).not.toBe(second.bridgeId);
	const poll = bridge("next", { bridgeId: first.bridgeId });
	expect(await entries(remote, threadId)).toEqual([]);
	const closing = performance.now();
	expect(await bridge("close", { bridgeId: first.bridgeId })).toEqual({ closed: true });
	expect(await poll).toEqual({ packet: null });
	expect(performance.now() - closing).toBeLessThan(5_000);
	expect(await bridge("close", { bridgeId: first.bridgeId })).toEqual({ closed: false });
	await expect(bridge("next", { bridgeId: first.bridgeId })).rejects.toMatchObject({
		code: "unavailable",
	});
	const migrationId = Bun.randomUUIDv7();
	const moving = remote.call("thread.move", { threadId, toHostId: home.hostId, migrationId });
	const packet = (await bridge("next", { bridgeId: second.bridgeId })).packet as {
		message: { nonce: string; target: string };
	};
	expect(packet.message.target).toBe(home.hostId);
	expect(await bridge("close", { bridgeId: second.bridgeId })).toEqual({ closed: true });
	const result = await home.call("thread.move.bridge", {
		op: "apply",
		threadId,
		peerHostId: remote.hostId,
		packet,
	});
	expect(
		await bridge("reply", {
			packet: { ...(result.packet as object), nonce: packet.message.nonce },
		}),
	).toEqual({ accepted: true });
	await moving;
	await settled(remote, migrationId);
	expect((await home.call("thread.get", { threadId })).thread).toMatchObject({
		host_id: home.hostId,
		placement_epoch: 2,
		placement_state: "here",
	});
}, 45000);

const cuts = [
	["source", "after:move-intent"],
	["source", "after:move-snapshot"],
	["destination", "after:move-transfer"],
	["destination", "after:move-verify"],
	["source", "after:thread-move-stage"],
	["source", "after:move-release"],
	["destination", "after:move-activate"],
	["destination", "after:move-settle"],
	["destination", "after:move-complete"],
	["source", "after:move-tombstone"],
] as const;

test.each(cuts)(
	"SIGKILL of the %s at %s leaves the thread with exactly one owner and every entry once",
	async (side, stage) => {
		await using clean = new AsyncDisposableStack();
		const thread = `thr_01J9MANT0000000000000003${String(cuts.findIndex((c) => c[1] === stage)).padStart(2, "0")}`;
		const { source, destination, before } = await travelling(clean, thread);
		const victim = side === "source" ? source : destination;
		await victim.armCut(stage);
		const migrationId = Bun.randomUUIDv7();
		const move = () =>
			source.call("thread.move", { threadId: thread, toHostId: destination.hostId, migrationId });
		const first = move().catch((error: unknown) => error);
		const killed = await victim.cut(stage);
		expect(killed.daemon).toBe(true);
		expect(killed.requestId).toBe(migrationId);
		await first;
		await victim.restart();
		expect(await move()).toMatchObject({ migrationId });
		await settled(source, migrationId);
		await assertMoved(source, destination, thread, before);
	},
	120000,
);

test("a move cancelled after a source crash returns to the source at the next epoch", async () => {
	await using clean = new AsyncDisposableStack();
	const thread = "thr_01J9MANT000000000000000399";
	const { source, destination, before } = await travelling(clean, thread);
	await source.armCut("after:move-snapshot");
	const migrationId = Bun.randomUUIDv7();
	const first = source
		.call("thread.move", { threadId: thread, toHostId: destination.hostId, migrationId })
		.catch((error: unknown) => error);
	await source.cut("after:move-snapshot");
	await first;
	await source.pauseAt("after:thread-move-stage");
	await source.restart();
	await source.paused("after:thread-move-stage");
	expect(await source.call("thread.move.cancel", { migrationId })).toMatchObject({
		migrationId,
		phase: "aborted",
	});
	await source.resume("after:thread-move-stage");
	expect((await source.call("thread.get", { threadId: thread })).thread).toMatchObject({
		placement_state: "here",
		placement_epoch: 2,
	});
	await expect(destination.call("thread.get", { threadId: thread })).rejects.toThrow();
	await source.call("thread.submit", { threadId: thread, text: "Still here?" });
	const after = await answered(source, thread, 2);
	expect(after.slice(0, before.length)).toEqual(before);
	const again = Bun.randomUUIDv7();
	await source.call("thread.move", {
		threadId: thread,
		toHostId: destination.hostId,
		migrationId: again,
	});
	await settled(source, again);
	await assertMoved(source, destination, thread, after, 2);
	await expect(source.call("thread.move.cancel", { migrationId: again })).rejects.toThrow();
}, 120000);

test("an abandoned reservation is released at its deadline without another move attempt", async () => {
	await using clean = new AsyncDisposableStack();
	const thread = "thr_01J9MANT000000000000000398";
	const { source, destination, before } = await travelling(clean, thread);
	await source.armCut("after:move-preflight");
	const migrationId = Bun.randomUUIDv7();
	const first = source
		.call("thread.move", { threadId: thread, toHostId: destination.hostId, migrationId })
		.catch((error: unknown) => error);
	expect(await source.cut("after:move-preflight")).toMatchObject({
		daemon: true,
		requestId: migrationId,
	});
	await first;
	await source.pauseAt("after:move-deadline");
	await source.restart();
	expect(await source.call("move.status", { migrationId })).toMatchObject({ migrations: [] });
	expect((await source.call("thread.get", { threadId: thread })).thread).toMatchObject({
		placement_state: "here",
		placement_epoch: 1,
	});
	const pastDeadline = 5 * 60_000 + 1_000;
	await source.advance(pastDeadline);
	expect(await source.paused("after:move-deadline")).toBe(migrationId);
	await source.resume("after:move-deadline");
	await destination.advance(pastDeadline);
	const again = Bun.randomUUIDv7();
	await source.call("thread.move", {
		threadId: thread,
		toHostId: destination.hostId,
		migrationId: again,
	});
	await settled(source, again);
	await assertMoved(source, destination, thread, before);
}, 120000);

test("a project home move waits for an in-flight thread move instead of stranding it", async () => {
	await using clean = new AsyncDisposableStack();
	const thread = "thr_01J9MANT000000000000000397";
	const { source, destination, before } = await travelling(clean, thread);
	await source.pauseAt("after:thread-move-stage");
	const migrationId = Bun.randomUUIDv7();
	await source.call("thread.move", { threadId: thread, toHostId: destination.hostId, migrationId });
	await source.paused("after:thread-move-stage");
	const moveHome = () =>
		source.call("project.move", { projectId, destination: destination.hostId, expectEpoch: 1 });
	await expect(moveHome()).rejects.toThrow(/still settling/);
	await source.resume("after:thread-move-stage");
	await settled(source, migrationId);
	await assertMoved(source, destination, thread, before);
	expect(await moveHome()).toMatchObject({ homeEpoch: 2, to: destination.hostId });
	const back = Bun.randomUUIDv7();
	await until(
		() =>
			destination
				.call("thread.move", { threadId: thread, toHostId: source.hostId, migrationId: back })
				.catch(() => undefined),
		30000,
	);
	await settled(destination, back);
	expect((await source.call("thread.get", { threadId: thread })).thread).toMatchObject({
		host_id: source.hostId,
		placement_state: "here",
		placement_epoch: 3,
	});
}, 120000);

test("an abandoned project home move is given up at its deadline and thread moves work again", async () => {
	await using clean = new AsyncDisposableStack();
	const thread = "thr_01J9MANT000000000000000396";
	const { source, destination, before } = await travelling(clean, thread);
	const moveHome = () =>
		source.call("project.move", { projectId, destination: destination.hostId, expectEpoch: 1 });
	await source.armCut("after:home-stage");
	const abandoned = moveHome().catch((error: unknown) => error);
	expect(await source.cut("after:home-stage")).toMatchObject({ daemon: true });
	await abandoned;
	await source.pauseAt("after:home-move-abandoned");
	await source.restart();
	const moveThread = (migrationId: string) =>
		source.call("thread.move", { threadId: thread, toHostId: destination.hostId, migrationId });
	await expect(moveThread(Bun.randomUUIDv7())).rejects.toThrow();
	const pastDeadline = 10 * 60_000 + 1_000;
	await source.advance(pastDeadline);
	expect(typeof (await source.paused("after:home-move-abandoned"))).toBe("string");
	await source.resume("after:home-move-abandoned");
	await destination.advance(pastDeadline);
	const again = Bun.randomUUIDv7();
	await moveThread(again);
	await settled(source, again);
	await assertMoved(source, destination, thread, before);
	expect(await moveHome()).toMatchObject({ homeEpoch: 2, to: destination.hostId });
}, 120000);

test("a thread with spilled command output and an attached blob moves to the destination host and serves both blobs there", async () => {
	await using clean = new AsyncDisposableStack();
	const thread = "thr_01J9MANT000000000000000395";
	const { endpoint } = startResponses((request) => {
		const output = (request.input as { call_id?: string; output?: string }[]).findLast(
			(item) => item.call_id === "big-move-1" && typeof item.output === "string",
		)?.output;
		return output === undefined
			? [
					{
						name: "exec_command",
						id: "big-move-1",
						args: { cmd: "yes hudson-move-blob | head -n 20000", yield_time_ms: 30000 },
					},
				]
			: "Printed.";
	});
	clean.defer(() => endpoint.stop(true));
	const project = await startMissionProject(clean, endpoint.url.origin, 2);
	const [source, destination] = project.hosts;
	if (!source || !destination) throw new Error("Expected two hosts");

	await source.call("thread.create", {
		threadId: thread,
		projectId,
		title: "Thread with blobs",
		inferenceProfileId: profileId,
	});

	const upload = new TextEncoder().encode("moved attachment ".repeat(2000));
	const hash = new Bun.CryptoHasher("sha256").update(upload).digest("hex");
	await source.call("blob.put.begin", { hash, size: upload.byteLength, mime: "text/plain" });
	await source.call("blob.put.part", {
		hash,
		offset: 0,
		dataBase64Url: Buffer.from(upload).toString("base64url"),
	});
	await source.call("blob.put.end", { hash });

	await source.call("thread.submit", {
		threadId: thread,
		text: "Print and move.",
		attachments: [{ hash, mediaType: "text/plain", name: "notes.txt", size: upload.byteLength }],
	});

	const page = await until(async () => {
		const res = await source.call("thread.entries", {
			thread,
			conversation: "active",
			bodies: "full",
		});
		const text = JSON.stringify(res);
		return text.includes("Printed.") ? text : undefined;
	}, 30000);
	const cmdId = /"commandId":"(cmd_[A-Z0-9]+)"/u.exec(page)?.[1];
	expect(cmdId).toBeDefined();

	const migrationId = Bun.randomUUIDv7();
	await source.call("thread.move", {
		threadId: thread,
		toHostId: destination.hostId,
		migrationId,
	});
	await settled(source, migrationId);

	const movedOut = await destination.call("blob.get", { threadId: thread, cmdId });
	expect(Buffer.from(String(movedOut.dataBase64Url), "base64url").toString("utf8")).toBe(
		"hudson-move-blob\n".repeat(20000),
	);
	const movedAtt = await destination.call("blob.get", { threadId: thread, hash });
	expect(Buffer.from(String(movedAtt.dataBase64Url), "base64url").equals(Buffer.from(upload))).toBe(
		true,
	);
}, 120000);

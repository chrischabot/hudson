import { expect, test } from "bun:test";
import { closeSync, openSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

type Host = Awaited<ReturnType<typeof startHost>>;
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

const thread = async (host: Host, threadId: string) =>
	(await host.call("thread.get", { threadId })) as {
		thread: { placement_state: string; placement_epoch: number; directory_path: string };
		activeRunner: { pid: number } | null;
		recovery: { kind: string; reason?: string; sha256?: string } | null;
	};

test("a host crash mid-turn recovers the thread on reboot and answers the turn once", async () => {
	await using clean = new AsyncDisposableStack();
	const gate = Promise.withResolvers<void>();
	clean.defer(() => gate.resolve());
	let requests = 0;
	const { endpoint } = startResponses(async () => {
		if (++requests === 1) await gate.promise;
		return "The Nile, by most measures.";
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());
	const threadId = "thr_01J9MANT000000000000000401";
	await host.call("thread.create", { threadId, title: "Crash", inferenceProfileId: PROFILE });
	await host.call("thread.submit", { threadId, text: "Which river is longest?" });
	await until(async () => (requests > 0 ? true : undefined));
	const runner = await until(async () => (await thread(host, threadId)).activeRunner ?? undefined);
	process.kill(runner.pid, "SIGKILL");
	await host.crash();
	gate.resolve();
	await host.restart();
	expect((await thread(host, threadId)).thread.placement_state).toBe("here");
	const after = await answered(host, threadId, 1);
	expect(after.filter((e) => e.endsWith(":user:Which river is longest?"))).toHaveLength(1);
	expect(after.filter((e) => e.includes(":assistant:"))).toHaveLength(1);
	expect((await thread(host, threadId)).recovery).toBeNull();
}, 120000);

const interruptedTurn = async (stop: (host: Host, runner: number) => Promise<void>) => {
	await using clean = new AsyncDisposableStack();
	const gate = Promise.withResolvers<void>();
	clean.defer(() => gate.resolve());
	let requests = 0;
	const { endpoint } = startResponses(async () => {
		if (++requests === 1) await gate.promise;
		return "The Nile, by most measures.";
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());
	const threadId = "thr_01J9MANT000000000000000403";
	await host.call("thread.create", { threadId, title: "Power cut", inferenceProfileId: PROFILE });
	await host.call("thread.submit", { threadId, text: "Which river is longest?" });
	await until(async () => (requests > 0 ? true : undefined));
	const runner = await until(async () => (await thread(host, threadId)).activeRunner ?? undefined);
	await stop(host, runner.pid);
	gate.resolve();
	await host.restart();
	await until(async () => (requests > 1 ? true : undefined), 30_000);
	const after = await answered(host, threadId, 1);
	expect(after.filter((e) => e.endsWith(":user:Which river is longest?"))).toHaveLength(1);
	expect(after.filter((e) => e.includes(":assistant:"))).toHaveLength(1);
};

test("a turn cut off by a power loss is answered after the restart before anyone opens the thread", async () => {
	await interruptedTurn(async (host, runner) => {
		await host.crash();
		process.kill(runner, "SIGKILL");
	});
}, 120000);

test("a turn cut off by quitting Hudson is answered after the restart before anyone opens the thread", async () => {
	await interruptedTurn((host) => host.halt());
}, 120000);

test("damaged thread storage is quarantined with an owner-visible receipt and restored from a verified snapshot", async () => {
	await using clean = new AsyncDisposableStack();
	let answers = 0;
	const { endpoint } = startResponses(() => `Answer ${++answers}.`);
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());
	const threadId = "thr_01J9MANT000000000000000402";
	await host.call("thread.create", { threadId, title: "Damage", inferenceProfileId: PROFILE });
	await host.call("thread.submit", { threadId, text: "Which river is longest?" });
	const before = await answered(host, threadId, 1);
	const directory = (await thread(host, threadId)).thread.directory_path;
	await host.halt();
	await host.restart();
	const snapshot = await until(
		() =>
			host
				.call("recovery.snapshot.read", { threadId, epoch: 1 })
				.then((part) => part as { manifestSha256: string; size: number; data: string })
				.catch(() => undefined),
		20000,
	);
	expect(Buffer.from(snapshot.data, "base64").byteLength).toBe(Math.min(snapshot.size, 65536));
	await host.halt();
	const database = join(directory, "thread.sqlite");
	const size = statSync(database).size;
	const fd = openSync(database, "r+");
	try {
		const garbage = new Uint8Array(4096).fill(0xa5);
		for (let offset = 4096; offset < size; offset += 4096) writeSync(fd, garbage, 0, 4096, offset);
	} finally {
		closeSync(fd);
	}
	await host.restart();
	await host.call("thread.submit", { threadId, text: "And the widest?" }).catch(() => undefined);
	const quarantined = await until(async () => {
		const view = await thread(host, threadId);
		return view.thread.placement_state === "quarantined" && view.recovery ? view : undefined;
	}, 30000);
	expect(quarantined.recovery).toMatchObject({ kind: "quarantined" });
	await expect(entries(host, threadId)).rejects.toThrow();
	const recovered = await cli(host, "thread", "recover", threadId, "--json");
	expect(recovered.stderr).toBe("");
	expect(recovered.code).toBe(0);
	expect(JSON.parse(recovered.stdout)).toMatchObject({
		threadId,
		outcome: "restored",
		sha256: snapshot.manifestSha256,
		placementEpoch: quarantined.thread.placement_epoch,
	});
	expect((await thread(host, threadId)).recovery).toMatchObject({ kind: "restored" });
	expect((await thread(host, threadId)).thread.placement_state).toBe("here");
	const after = await answered(host, threadId, 2);
	expect(after.slice(0, before.length)).toEqual(before);
	expect(after.filter((e) => e.endsWith(":user:And the widest?"))).toHaveLength(1);
	await expect(host.call("thread.recover", { threadId })).rejects.toThrow();
}, 120000);

test("a torn restore marker does not stop the host from starting and doctor reports the failed boot recovery", async () => {
	await using clean = new AsyncDisposableStack();
	const { endpoint } = startResponses(() => "The Nile.");
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(() => host.stop());
	const doctor = async () => {
		const run = await cli(host, "doctor", "migrations", "--json");
		return (
			JSON.parse(run.stdout) as { rows: { code: string; status: string; detail: string }[] }
		).rows.find((row) => row.code === "migrations.boot_recovery");
	};
	expect(await doctor()).toMatchObject({ status: "ok" });
	const threadId = "thr_01J9MANT000000000000000403";
	await host.call("thread.create", { threadId, title: "Torn", inferenceProfileId: PROFILE });
	await host.call("thread.submit", { threadId, text: "Which river is longest?" });
	await answered(host, threadId, 1);
	const directory = (await thread(host, threadId)).thread.directory_path;
	await host.halt();
	const database = join(directory, "thread.sqlite");
	const size = statSync(database).size;
	const fd = openSync(database, "r+");
	try {
		const garbage = new Uint8Array(4096).fill(0xa5);
		for (let offset = 4096; offset < size; offset += 4096) writeSync(fd, garbage, 0, 4096, offset);
	} finally {
		closeSync(fd);
	}
	await host.restart();
	await host.call("thread.submit", { threadId, text: "And the widest?" }).catch(() => undefined);
	await until(async () => {
		const view = await thread(host, threadId);
		return view.thread.placement_state === "quarantined" ? view : undefined;
	}, 30000);
	await host.halt();
	writeFileSync(join(directory, "restore-marker.json"), '{"threadId":"thr_01J9MANT0000');
	await host.restart();
	expect((await host.call("host.identity")) as { hostId: string }).toMatchObject({
		hostId: host.hostId,
	});
	const row = await doctor();
	expect(row?.status).toBe("fail");
	expect(row?.detail).toContain("Thread recovery at the last daemon start");
	expect(row?.detail).toContain("JSON");
	expect((await thread(host, threadId)).thread.placement_state).toBe("quarantined");
}, 120000);

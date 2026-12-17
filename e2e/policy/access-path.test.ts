import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const MAIN = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;

const hudson = async (home: string, ...args: string[]) => {
	const proc = Bun.spawn([process.execPath, MAIN, ...args], {
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HUDSON_HOME: home, LANG: "en_US.UTF-8" },
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { code, stdout, stderr };
};

const outputOf = (request: Record<string, unknown>, callId: string) =>
	(request.input as { call_id?: string; output?: string }[]).findLast(
		(item) => item.call_id === callId && typeof item.output === "string",
	)?.output;

const entriesText = async (host: Awaited<ReturnType<typeof startHost>>, threadId: string) =>
	JSON.stringify(
		await host.call("thread.entries", { thread: threadId, conversation: "active", bodies: "full" }),
	);

test("a force push is held for the owner, answered after a daemon crash, and runs exactly once", async () => {
	let marker = "";
	const { endpoint } = startResponses((request) => {
		const output = outputOf(request, "push-1");
		if (output === undefined)
			return [
				{
					name: "exec_command",
					id: "push-1",
					args: {
						cmd: `echo run >> ${marker}; git push --force origin main; true`,
						yield_time_ms: 30000,
					},
				},
			];
		return `Push finished: ${output}`;
	});
	const host = await startHost(endpoint.url.origin);
	try {
		const threadId = "thr_01J9MANT000000000000000201";
		await host.call("thread.create", { threadId, title: "Push", inferenceProfileId: PROFILE });
		await host.call("access.set", { threadId, setting: { level: "full" } });
		marker = join(host.home, "push.log");
		await host.call("thread.submit", { threadId, text: "Force push main." });
		const held = await until(async () => {
			const { interactions } = (await host.call("interaction.list", { threadId })) as {
				interactions: { id: string; status: string; payload?: { patterns?: string[] } }[];
			};
			return interactions.find((interaction) => interaction.status === "open");
		}, 30000);
		expect(held.payload?.patterns).toContain("vcs.force");
		expect(existsSync(marker)).toBe(false);
		await host.crash();
		await host.restart();
		expect(existsSync(marker)).toBe(false);
		const listed = await hudson(host.home, "approval", "list");
		expect(listed.stdout).toContain(held.id);
		const allowed = await hudson(host.home, "approval", "allow", held.id);
		expect(allowed).toMatchObject({ code: 0 });
		expect(allowed.stdout).toContain("Allowed echo run");
		expect(allowed.stdout).toContain("git push --force origin main");
		const answer = await until(async () => {
			const text = await entriesText(host, threadId);
			return text.includes("Push finished:") ? text : undefined;
		}, 30000);
		expect(answer).toContain("Process exited with code 0");
		expect(readFileSync(marker, "utf8")).toBe("run\n");
		const trail = await until(async () => {
			const listed = await hudson(host.home, "audit", "--thread", threadId, "--json");
			const { records } = JSON.parse(listed.stdout) as {
				records: { kind: string; outcome?: string; entry?: string }[];
			};
			return records.some((record) => record.kind === "action") ? records : undefined;
		}, 15000);
		expect(trail.map((record) => record.kind)).toEqual(["guard", "approval", "action"]);
		expect(trail[0]).toMatchObject({
			outcome: "asked",
			entry: held.id,
			guard: { pattern: held.payload?.patterns?.[0], path: "confirm" },
		});
		expect(trail[1]).toMatchObject({
			outcome: "approved",
			guardAnswer: { interaction: held.id, answer: "allow", via: "device" },
		});
		expect(trail[2]).toMatchObject({
			outcome: "approved",
			action: { tool: "exec_command", argsDigest: "push-1" },
		});
		const verified = await hudson(host.home, "audit", "verify", "--json");
		expect(verified.code).toBe(0);
		expect(JSON.parse(verified.stdout)).toMatchObject({ ok: true });
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 90000);

test("a workspace thread can write inside its workspace but the sandbox denies a write outside it", async () => {
	const outside = join(homedir(), `.hh-sandbox-probe-${process.pid}`);
	const { endpoint } = startResponses((request) => {
		const inside = outputOf(request, "inside-1");
		if (inside === undefined)
			return [
				{
					name: "exec_command",
					id: "inside-1",
					args: { cmd: "echo kept > inside.txt && cat inside.txt" },
				},
			];
		const leaked = outputOf(request, "outside-1");
		if (leaked === undefined)
			return [{ name: "exec_command", id: "outside-1", args: { cmd: `echo leaked > ${outside}` } }];
		return `Inside: ${inside}\nOutside: ${leaked}`;
	});
	const host = await startHost(endpoint.url.origin);
	try {
		const threadId = "thr_01J9MANT000000000000000202";
		await host.call("thread.create", { threadId, title: "Sandbox", inferenceProfileId: PROFILE });
		expect(await host.call("access.get", { threadId })).toMatchObject({
			setting: { level: "workspace" },
		});
		await host.call("thread.submit", { threadId, text: "Write two files." });
		const text = await until(async () => {
			const entries = await entriesText(host, threadId);
			return entries.includes("Outside:") ? entries : undefined;
		}, 30000);
		expect(text).toContain("kept");
		expect(text).toContain("Operation not permitted");
		expect(existsSync(outside)).toBe(false);
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 60000);

test("a stop issued across a daemon crash interrupts the running command, and an effect without an undo cannot be undone", async () => {
	let marker = "";
	let pidFile = "";
	const { endpoint } = startResponses((request) =>
		outputOf(request, "long-1") === undefined
			? [
					{
						name: "exec_command",
						id: "long-1",
						args: {
							cmd: `echo $$ > ${pidFile}; echo started >> ${marker}; while [ -f ${marker} ] && [ ! -f ${marker}.released ]; do sleep 0.1; done; echo late >> ${marker}`,
							yield_time_ms: 30000,
						},
					},
				]
			: "Finished.",
	);
	const host = await startHost(endpoint.url.origin);
	try {
		marker = join(host.home, "long.log");
		pidFile = join(host.home, "long.pid");
		const threadId = "thr_01J9MANT000000000000000203";
		await host.call("thread.create", { threadId, title: "Stop", inferenceProfileId: PROFILE });
		await host.call("access.set", { threadId, setting: { level: "full" } });
		await host.call("thread.submit", { threadId, text: "Run the long job." });
		await until(async () => (existsSync(marker) ? true : undefined), 30000);
		await host.crash();
		await host.restart();
		const cli = await hudson(host.home, "stop", threadId, "--json");
		expect(cli.code).toBe(0);
		const stopped = JSON.parse(cli.stdout) as {
			applied: boolean;
			runId?: string;
			effects: unknown[];
		};
		expect(stopped.applied).toBe(true);
		expect(stopped.runId).toBeDefined();
		const text = await until(async () => {
			const entries = await entriesText(host, threadId);
			return /interrupt|terminated|stopped/iu.test(entries) ? entries : undefined;
		}, 30000);
		expect(text).not.toContain("Finished.");
		const childPid = Number(readFileSync(pidFile, "utf8").trim());
		await until(async () => {
			try {
				process.kill(childPid, 0);
				return undefined;
			} catch {
				return true;
			}
		}, 10000);
		writeFileSync(`${marker}.released`, "ok");
		await Bun.sleep(200);
		expect(readFileSync(marker, "utf8")).toBe("started\n");
		await expect(
			host.call("control.undo", { threadId, runId: stopped.runId, recordId: "1" }),
		).rejects.toThrow();
		expect(await hudson(host.home, "pause", "thread", threadId)).toMatchObject({ code: 0 });
		const paused = (await host.call("host.status", {})) as { suspensions: unknown[] };
		expect(JSON.stringify(paused)).not.toContain(threadId);
		expect(await hudson(host.home, "pause")).toMatchObject({ code: 0 });
		expect(JSON.stringify(await host.call("host.status", {}))).toContain('"scope":"host"');
		expect(await hudson(host.home, "resume")).toMatchObject({ code: 0 });
		expect(JSON.stringify(await host.call("host.status", {}))).not.toContain('"scope":"host"');
		expect(await hudson(host.home, "resume", "thread", threadId)).toMatchObject({ code: 0 });
		const listed = await hudson(host.home, "audit", "--json");
		const halts = (
			JSON.parse(listed.stdout) as { records: { kind: string; reason?: string }[] }
		).records.filter((record) => record.kind === "halt" || record.kind === "resume");
		expect(halts.map((record) => [record.kind, record.reason])).toEqual([
			["halt", "stop"],
			["halt", `pause thread ${threadId}`],
			["halt", "pause host *"],
			["resume", "resume host *"],
			["resume", `resume thread ${threadId}`],
		]);
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 90000);

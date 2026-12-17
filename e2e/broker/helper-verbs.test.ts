import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectBrokerUnix } from "@hudson/broker/transport";
import { formatHostBrokerSessionTicket } from "@hudson/host/runners";
import { openHostStoreWorker } from "@hudson/host/store";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";

const DAEMON = "dmn_brokerjourney000000000";
const MAIN = new URL("../../apps/cli/src/main.ts", import.meta.url).pathname;

const baseEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "en_US.UTF-8" };

const run = async (args: readonly string[], env: Record<string, string> = {}) => {
	const proc = Bun.spawn([process.execPath, MAIN, ...args], {
		env: { ...baseEnv, ...env },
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

const lineReader = (stream: ReadableStream<Uint8Array>) => {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffered = "";
	return async () => {
		for (;;) {
			const newline = buffered.indexOf("\n");
			if (newline >= 0) {
				const line = buffered.slice(0, newline);
				buffered = buffered.slice(newline + 1);
				return JSON.parse(line) as Record<string, unknown>;
			}
			const next = await reader.read();
			if (next.done) throw new Error(`The broker closed stdout after ${JSON.stringify(buffered)}`);
			buffered += decoder.decode(next.value, { stream: true });
		}
	};
};

test("hudson broker runs the supervised broker with JSONL lifecycle and control on stdio", async () => {
	const home = await mkdtemp(join(tmpdir(), "hh-brk-"));
	const hostScope = await Effect.runPromise(Scope.make());
	try {
		await Effect.runPromise(
			openHostStoreWorker({ databasePath: join(home, "host.sqlite") }).pipe(
				Scope.provide(hostScope),
			),
		);
		const socket = join(home, "broker.sock");
		const ticketKey = randomBytes(32);
		const broker = Bun.spawn([process.execPath, MAIN, "broker"], {
			env: {
				...baseEnv,
				HUDSON_HOME: home,
				HUDSON_BROKER_SOCKET: socket,
				HUDSON_BROKER_TICKET_KEY: ticketKey.toString("hex"),
				HUDSON_BROKER_EPOCH: "3",
			},
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
		});
		const next = lineReader(broker.stdout);
		const ready = await next();
		expect(ready).toMatchObject({ event: "ready", socket, epoch: 3 });
		expect(ready.methods).toBeGreaterThan(10);

		broker.stdin.write("not json\n");
		expect(await next()).toMatchObject({ event: "error" });
		broker.stdin.write('{"type":"status"}\n');
		expect(await next()).toMatchObject({ event: "status", socket, epoch: 3 });

		const listed = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const client = yield* connectBrokerUnix(socket);
					const nowMs = Date.now();
					const ticket = formatHostBrokerSessionTicket({
						key: ticketKey,
						brokerEpoch: 3,
						threadId: "host",
						runnerInstanceId: DAEMON,
						placementEpoch: 0,
						expiresAt: nowMs + 60_000,
						nonce: randomBytes(16).toString("hex"),
						principal: "host",
					});
					yield* client.hello({
						ticket,
						threadId: "host",
						runnerInstanceId: DAEMON,
						placementEpoch: 0,
					});
					yield* client.call("secrets.owner.set", { name: "JOURNEY_TOKEN", value: "s3cret" });
					return yield* client.call("secrets.owner.list", {});
				}),
			),
		);
		expect(JSON.stringify(listed)).toContain("JOURNEY_TOKEN");
		expect(JSON.stringify(listed)).not.toContain("s3cret");

		broker.stdin.write('{"type":"stop"}\n');
		expect(await next()).toEqual({ event: "stopped", status: 0 });
		expect(await broker.exited).toBe(processExitCodes.clean);
	} finally {
		await Effect.runPromise(Scope.close(hostScope, Exit.void));
		await rm(home, { recursive: true, force: true });
	}
}, 60000);

test("hudson broker refuses arguments and a missing supervisor launch configuration", async () => {
	const extra = await run(["broker", "--now"]);
	expect(extra.code).toBe(processExitCodes.usage);
	const bare = await run(["broker"]);
	expect(bare.code).toBe(processExitCodes.incompatible);
	expect(bare.stderr).toContain("HUDSON_BROKER_TICKET_KEY");
	expect(bare.stdout).toBe("");
});

test("hudson helper policy-budgets measures the no-rule hook and sandboxed spawn, then removes its temp tree", async () => {
	const temp = await mkdtemp(join(tmpdir(), "hh-pb-"));
	try {
		const result = await run(["helper", "policy-budgets"], { TMPDIR: temp });
		expect(result.code, result.stderr).toBe(processExitCodes.clean);
		const lines = result.stdout.trim().split("\n");
		expect(lines).toHaveLength(1);
		const report = JSON.parse(lines[0] ?? "{}") as {
			hook: {
				observedCalls: number;
				externalEffects: number;
				ownerRules: number;
				noRuleHookUs: number[];
			};
			spawn: {
				mechanism: string;
				spawnWarmup: number;
				checked: number;
				verifiedOutputs: number;
				pairs: { first: string; directMs: number; managedMs: number }[];
			};
		};
		expect(report.hook).toMatchObject({ observedCalls: 6000, externalEffects: 0, ownerRules: 0 });
		expect(report.hook.noRuleHookUs).toHaveLength(5000);
		expect(report.spawn).toMatchObject({
			mechanism: process.platform === "darwin" ? "seatbelt" : "bwrap",
			spawnWarmup: 6,
			checked: 100,
			verifiedOutputs: 212,
		});
		expect(report.spawn.pairs).toHaveLength(100);
		expect(new Set(report.spawn.pairs.map((pair) => pair.first))).toEqual(
			new Set(["direct", "managed"]),
		);
		expect(await readdir(temp)).toEqual([]);
	} finally {
		await rm(temp, { recursive: true, force: true });
	}
}, 300000);

test("the retired runner streaming helpers are usage errors", async () => {
	for (const sub of ["managed-shell", "sandbox-command"]) {
		const result = await run(["helper", sub]);
		expect(result.code).toBe(processExitCodes.usage);
		expect(result.stderr).toContain("Unknown helper subcommand");
	}
});

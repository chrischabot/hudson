import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { rpMethodNames, rpMethodTable } from "@hudson/protocol/rp";
import { isSspMethodName, sspMethodNames, sspMethodTable } from "@hudson/protocol/ssp";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { openScenarioClient } from "./scenarios.ts";
import {
	clientHello,
	connectRaw,
	FrameValidator,
	type InProcessDaemon,
	type SocketKind,
	startInProcessDaemon,
} from "./session-trace.ts";

const accepts = (schema: Schema.Top, value: unknown) =>
	Exit.isSuccess(
		Schema.decodeUnknownExit(schema as Schema.Codec<unknown, unknown, never, never>)(value),
	);

async function probeReadMethods(socket: SocketKind, threadId: string) {
	const connection = await connectRaw(daemon.socketPath(socket));
	try {
		const client = await openScenarioClient(connection, daemon.tokenFor(socket));
		const answered: string[] = [];
		const drift: string[] = [];
		for (const method of daemon.sspMethods) {
			if (!isSspMethodName(method) || sspMethodTable[method].mutation) continue;
			const contract = sspMethodTable[method];
			const params = [{}, { threadId }, { thread: threadId }].find((candidate) =>
				accepts(contract.params, candidate),
			);
			if (params === undefined) continue;
			const res = await client.call(method, params);
			if (res.ok !== true) continue;
			answered.push(method);
			if (!accepts(contract.result, res.result)) drift.push(method);
		}
		return { answered, drift: drift.sort() };
	} finally {
		connection.close();
	}
}

let daemon: InProcessDaemon;

beforeAll(async () => {
	daemon = await startInProcessDaemon();
}, 60_000);

afterAll(async () => {
	await daemon.stop();
});

describe("SSP contract coverage of the daemon dispatcher", () => {
	test("every method the daemon serves has an sspMethodTable contract", () => {
		const uncontracted = daemon.sspMethods.filter((method) => !isSspMethodName(method));
		expect(uncontracted).toEqual([]);
	});

	test("every sspMethodTable contract is served by the daemon", () => {
		const served = new Set(daemon.sspMethods);
		const unserved: readonly string[] = sspMethodNames
			.filter((method) => !served.has(method))
			.sort();
		expect(unserved).toEqual([]);
	});

	test("every read-only method answered on a host with a thread and a project returns a result inside its contract", async () => {
		const connection = await connectRaw(daemon.socketPath("owner"));
		let threadId: string;
		try {
			const client = await openScenarioClient(connection, daemon.tokenFor("owner"));
			const created = await client.call("thread.create", { title: "Contract probe" });
			expect(created.ok).toBe(true);
			threadId = (created.result as { readonly threadId: string }).threadId;
			expect((await client.call("project.create", { name: "Contract probe" })).ok).toBe(true);
		} finally {
			connection.close();
		}
		const owner = await probeReadMethods("owner", threadId);
		expect(owner.answered.length).toBeGreaterThan(40);
		expect(owner.answered).toEqual(
			expect.arrayContaining(["project.list", "thread.get", "thread.queue.list", "workspace.list"]),
		);
		expect(owner.drift).toEqual([]);
		const member = await probeReadMethods("daemon", threadId);
		expect(member.answered).toContain("thread.get");
		expect(member.drift).toEqual([]);
	}, 120_000);

	test("the replay drift check flags served calls outside their contract and ignores refusals", () => {
		const validator = new FrameValidator();
		validator.client(clientHello("token"));
		const call = (id: number, method: string, params: Record<string, unknown>) =>
			validator.client({ t: "call", id, method, params, requestId: Bun.randomUUIDv7() });
		call(1, "no.such.method", {});
		validator.server({ t: "res", id: 1, ok: true, result: {} });
		call(2, "thread.rename", { threadId: 42, title: "x" });
		validator.server({ t: "res", id: 2, ok: true, result: { threadId: "thr_x", title: "x" } });
		call(3, "thread.archive", { threadId: "thr_x" });
		validator.server({ t: "res", id: 3, ok: true, result: { task: "t" } });
		call(4, "no.such.other", {});
		validator.server({ t: "res", id: 4, ok: false, error: { code: "unsupported", message: "no" } });
		call(5, "thread.get", { threadId: 42 });
		validator.server({ t: "res", id: 5, ok: false, error: { code: "invalid", message: "no" } });
		expect(validator.drift()).toEqual([
			"no.such.method served without an sspMethodTable contract",
			"thread.archive result outside its contract",
			"thread.rename accepted params outside its contract",
		]);
	});
});

describe("RP contract coverage of the daemon dispatcher", () => {
	test("every RP method the daemon serves has an rpMethodTable contract", () => {
		const uncontracted = daemon.rpMethods.filter((method) => !Object.hasOwn(rpMethodTable, method));
		expect(uncontracted).toEqual([]);
	});

	test("every runner-to-daemon rpMethodTable contract is served by the daemon", () => {
		const served = new Set(daemon.rpMethods);
		const unserved = rpMethodNames
			.filter((method) => rpMethodTable[method]?.direction === "runner_to_daemon")
			.filter((method) => !served.has(method))
			.sort();
		expect(unserved).toEqual([]);
	});

	test("the daemon serves no method the table assigns to the runner", () => {
		const misdirected = daemon.rpMethods
			.filter((method) => rpMethodTable[method]?.direction === "daemon_to_runner")
			.sort();
		expect(misdirected).toEqual([]);
	});
});
